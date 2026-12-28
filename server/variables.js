// Watches up to four variables of the running app. OpenOCD reads them over the system bus, so the
// app is not halted. Nothing is written here, and what cannot be read for sure is a gap and never
// an old value.
'use strict';
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const EspMap = require('../web/esp-map.js');
const VariableView = require('../web/variable-view.js');
const { run, tools } = require('./crash.js');
const { addressOf } = require('./program.js');

const period = 100;
const again = 500; // The app is compared at most this often while it is not known.
const late = 5 * period; // After this the values in between are not known.
const patient = 5; // So many batches in a row can fail before the page says why.
const { kept, most } = VariableView;
const sections = ['.dram0.data', '.dram0.bss'];
const hex = (value) => `0x${value.toString(16)}`;
const now = () => performance.timeOrigin + performance.now();
const reasons = { halted: 'the chip is halted', other: 'another core is selected in OpenOCD', unsure: 'the app uses its cache at the same moment, so a value could be an old one' };

const has = (name, size) => `${name} has ${size === 1 ? '1 byte' : `${size} bytes`}.`;
const inside = (name, size) => (size > 4 ? ` Name a part of it, such as ${name}.field or ${name}[0].` : '');

// The symbols, and after them one for each of these names that is a field or an element of a variable,
// such as s_wifi.connected or s_table[3].name.
async function withFields(elf, symbols, names) {
  const parts = names.filter((name) => name.length <= 1000 && /^[a-z_]\w{0,199}(\.[a-z_]\w{0,199}|\[\d{1,9}\]){1,20}$/i.test(name) && !symbols.some((one) => one.name === name)).map((name) => {
    const [base, ...steps] = name.match(/\w+/g);
    const whole = symbols.find((one) => one.name === base && one.address === addressOf(symbols, base));
    return { name, whole, steps: steps.map((one) => (/^\d/.test(one) ? Number(one) : one)) };
  }).filter(({ whole }) => whole?.object);
  if (parts.length === 0) return symbols;
  const asked = JSON.stringify(parts.map(({ whole, steps }) => [whole.address, whole.name, steps]));
  const output = await run({ python: 'riscv32-esp-elf-gdb', env: tools().env }, ['-nx', '-batch', '-iex', 'set auto-load off', '-ex', `python asked = ${asked}`, '-x', path.join(__dirname, 'fields.py'), elf], { task: 'read the types', name: 'debugger' });
  const line = output.split('\n').find((one) => one.startsWith('FIELDS '));
  if (!line) throw new Error('The debugger of ESP-IDF could not read the types in this ELF file.');
  return [...symbols, ...JSON.parse(line.slice(7)).map(({ problem, address, size }, index) => {
    if (problem) throw new Error(problem);
    return { ...parts[index].whole, name: parts[index].name, address, size };
  })];
}

// The variables with these names, or an error that says why one cannot be watched.
function choose(names, symbols, target) {
  if (!Array.isArray(names) || names.length < 1 || names.length > most || !names.every((one) => typeof one === 'string' && one)) throw new Error(`Name one to ${most} variables.`);
  const list = names.map((name) => {
    const found = symbols.filter((one) => one.name === name);
    if (found.length === 0) throw new Error(`The ELF file has no variable ${name}. Type its exact name.`);
    if (found.length > 1) throw new Error(`The ELF file has ${found.length} symbols with the name ${name}, so nobody knows which one is meant.`);
    const [{ address, size, object, section }] = found;
    if (!object) throw new Error(`${name} is no variable.`);
    if (size !== 4) throw new Error(`${has(name, size)} Only 4 bytes can be watched.${inside(name, size)}`);
    if (!sections.includes(section) || !VariableView.holds(target, address)) throw new Error(`${name} is not in the internal RAM where variables can be watched, or not at a multiple of 4.`);
    return { name, address };
  });
  if (new Set(list.map((one) => one.address)).size !== list.length) throw new Error('Two of these names are the same variable.');
  return list;
}

// Where a watchpoint can stand for the variable with this name, or an error that says why it cannot.
function variableOf(symbols, name, target) {
  const address = typeof name === 'string' && name ? addressOf(symbols, name) : null;
  const found = symbols.find((one) => one.name === name && one.address === address);
  if (!found?.object) throw new Error(`The ELF file has no variable ${name}. Type its exact name.`);
  const { size } = found;
  if (![1, 2, 4].includes(size)) throw new Error(`${has(name, size)} Only 1, 2 or 4 bytes can be followed.${inside(name, size)}`);
  if (address % size !== 0 || EspMap.at(target, address, size) !== 'RAM') throw new Error(`${name} is not in the internal RAM, where the chip can watch it.`);
  return { address, size };
}

// The bits of a number that the reader typed, or NaN if it does not fit into so many bytes.
function valueOf(text, size) {
  const known = /^(-?)(\d+|0x[0-9a-f]+)$/i.exec(String(text).trim());
  if (!known) return NaN;
  const all = 2 ** (8 * size);
  const value = known[1] ? -Number(known[2]) : Number(known[2]);
  return value < -all / 2 || value >= all ? NaN : (value + all) % all;
}

class VariableMonitor {
  constructor(esp, symbols, run = 1) {
    this.esp = esp;
    this.run = run; // A later run has a higher number.
    this.target = esp.target;
    this.chip = VariableView.of(esp.target);
    this.symbols = symbols;
    this.elf = esp.elf;
    this.hash = esp.hash;
    this.on = true;
    this.started = false; // Until then the page must not hear of it, since the start can still fail.
    this.commands = 0; // Goes up with everything that can have changed the app.
    this.sure = -1; // The number of commands when the app was last known to be that of the ELF file.
    this.asked = -Infinity;
    this.failed = 0; // Batches in a row that nobody can trust.
    this.samples = [];
    this.first = 0; // The number of the first sample that is still here.
    this.cut = false; // Whether samples were dropped, since the page did not ask for them.
    this.last = null; // When the last sample was taken.
    this.gap = null; // Why the next sample does not go on from the last one.
    this.paused = null;
    this.problem = null;
  }

  // All values in one go. OpenOCD looks at the core and its state in the same script. Where the
  // RAM is behind a cache, each value is followed by a look at the last request to that cache. If
  // it is not that of OpenOCD for this line, the value can be an old one, so it is read again.
  // OpenOCD gives a lone number back as it was written, such as 0x30, and + 0 makes 48 of it.
  script(symbols) {
    const { cores, sync } = this.chip;
    const places = symbols.map(({ address }) => (sync ? `${hex(address)} {${sync.caches} ${address - address % sync.line}}` : `${hex(address)} {}`)).join(' ');
    const read = sync ? `foreach turn {1 2 3} { set value [read_memory $at 32 1]; set seen {}; foreach one [read_memory ${hex(sync.address)} 32 2] { lappend seen [expr {$one + 0}] }; if {$seen eq $wanted} break; set value ? }`
      : 'set value [read_memory $at 32 1]';
    return `if {[lsearch {${cores.join(' ')}} [target current]] < 0} { set out other } elseif {[[target current] curstate] ne "running"} { set out halted } `
      + `else { set out values; foreach {at wanted} {${places}} { ${read}; append out " " $value } }; set out`;
  }

  async read(symbols = this.symbols) {
    const at = now();
    const answer = await this.esp.within(this.esp.send(this.script(symbols)));
    const took = now() - at;
    // This is traffic of the page and part of no command.
    this.esp.collect();
    const text = answer.slice(2).trim();
    if (!answer.startsWith('0')) throw new Error(`OpenOCD could not read the variables while the app runs. ${text}`.trim());
    if (text === 'halted' || text === 'other') return { state: text };
    const [first, ...all] = text.split(/\s+/);
    if (first !== 'values' || all.length !== symbols.length || !all.every((one) => /^(\?|0x[0-9a-f]{1,8}|\d{1,10})$/i.test(one) && (one === '?' || Number(one) < 2 ** 32))) throw new Error('OpenOCD gave no values for the variables.');
    return all.includes('?') ? { state: 'unsure' } : { at, took, values: all.map(Number) };
  }

  // The session, the file and the start that this belongs to can all be over in the meantime.
  get current() {
    return this.on && this.esp.elf === this.elf && !this.esp.problem;
  }

  // Asks the chip for the hash of its app. The answer counts only if nothing was sent since. This
  // must not be called in a turn, since it takes one of its own.
  async verify() {
    const { commands } = this;
    const same = await this.esp.compare({ hash: this.hash });
    if (same === true && commands === this.commands) this.sure = commands;
    return same;
  }

  async start() {
    try {
      const { state } = await this.esp.ask(() => this.read([]));
      if (state === 'halted') throw new Error('The chip is halted. Press Resume before starting Live variables.');
      if (state) throw new Error(`Select the core ${this.chip.cores[0]} in OpenOCD first.`);
      const same = await this.verify();
      if (same === false) throw new Error('This ELF file is not from the app on the chip. Choose the ELF file of the build that is flashed.');
      if (same !== true) throw new Error('Nobody can say yet whether this ELF file is that of the app on the chip. Let the app start, then try again.');
      await this.esp.ask(() => this.sample());
      if (this.samples.length === 0) throw new Error(this.gap ? `The variables could not be read, since ${this.gap}. Try again.` : 'The start was stopped.');
    } catch (error) {
      this.stop();
      throw error;
    }
    this.started = true;
    this.due = performance.now();
    this.plan();
  }

  // One look at a time. The next one is planned after it, so slow answers cannot pile up, and
  // commands of the reader come in between.
  plan() {
    if (!this.on) return;
    this.due = Math.max(this.due + period, performance.now());
    this.timer = setTimeout(() => this.look().catch((error) => this.fail(error.message)).finally(() => this.plan()), Math.max(0, this.due - performance.now()));
  }

  async look() {
    if (this.sure !== this.commands) {
      if (performance.now() - this.asked < again) return;
      this.asked = performance.now();
      const { state } = await this.esp.ask(() => this.read([]));
      if (!this.on) return;
      if (state) return this.wait(state);
      if (await this.verify() === false) throw new Error('Another app runs on the chip now, and this ELF file does not belong to it.');
    }
    await this.esp.ask(() => this.sample());
  }

  // Everything is looked at again here, since a command can have come before this turn.
  async sample() {
    if (!this.current || this.sure !== this.commands) return;
    const { state, ...next } = await this.read();
    if (!this.current || this.sure !== this.commands) return;
    if (state === 'unsure') {
      this.failed += 1;
      this.gap ??= reasons.unsure;
      if (this.failed >= patient) this.paused = reasons.unsure;
      return;
    }
    if (state) {
      // The app can have been changed while it was halted.
      this.interrupt(reasons[state]);
      return this.wait(state);
    }
    this.failed = 0;
    this.paused = null;
    if (this.last !== null && next.at - this.last > late) this.gap ??= 'no value was read for a while';
    if (this.last !== null && this.gap) next.gap = this.gap;
    this.gap = null;
    this.last = next.at;
    this.samples.push(next);
    if (this.samples.length > kept) {
      this.samples.splice(0, kept / 10);
      this.first += kept / 10;
      this.cut = true;
      this.samples[0] = { ...this.samples[0], gap: 'the page did not ask for a while' };
    }
    return undefined;
  }

  // Something was sent to the chip or has happened to it. The app has to be looked at again.
  interrupt(why) {
    this.commands += 1;
    this.gap ??= why;
  }

  wait(why) {
    this.paused = reasons[why];
    this.gap ??= reasons[why];
  }

  fail(message) {
    if (!this.on) return;
    this.problem = message;
    this.stop();
  }

  // Nothing has to be put back on the chip, so this cannot fail. A read on its way is dropped.
  stop() {
    this.on = false;
    clearTimeout(this.timer);
  }

  // The samples that the page does not have yet. They are kept until it says how many of this run it
  // has `seen`, since an answer can get lost on its way.
  report({ run, seen } = {}) {
    if (!this.started) return null;
    if (run === this.run && Number.isInteger(seen)) this.first += this.samples.splice(0, Math.max(0, seen - this.first)).length;
    const { target, symbols, on, paused, problem, cut, first, samples } = this;
    return { run: this.run, target, symbols, on, paused, problem, cut, first, samples };
  }
}

module.exports = { VariableMonitor, choose, valueOf, variableOf, withFields };
