// Watches the cache counters of a chip while its app runs. OpenOCD reads them over the system bus,
// so the app is not halted. The counters are switched on only if nobody else uses them, and only
// what was switched on here is switched off again. They are cleared only if all of them were
// switched on here and one is nearly full. Those of the app are never cleared.
'use strict';
const { performance } = require('node:perf_hooks');
const CacheCounters = require('../web/cache-counters.js');

const period = 100;
const kept = 3000; // Samples that wait for the page. That is five minutes.
const nearly = 3e9; // The fastest counter seen needs ten seconds from here to its end.
const hex = (value) => `0x${value.toString(16)}`;
const now = () => performance.timeOrigin + performance.now();
const cleared = 'the counters were nearly full, so ESP Debug Lab cleared them';
const paused = { halted: 'the target is halted', other: 'another core is selected in OpenOCD', off: 'the app has switched the counters off' };

class CacheMonitor {
  constructor(esp, run = 1) {
    this.esp = esp;
    this.run = run; // A later run has a higher number.
    this.target = esp.target;
    this.map = CacheCounters.of(esp.target);
    this.on = true;
    this.started = false; // Until then the page must not hear of it, since the start can still fail.
    this.owned = this.map.controls.map(() => 0); // The bits that were switched on here.
    this.given = false; // Whether the app has taken over some that were switched on here.
    this.left = false; // Whether such ones were still on at the end.
    this.units = [];
    this.caches = this.map.caches.map(() => null); // The size and the line of each, once they were read.
    this.samples = [];
    this.first = 0; // The number of the first sample that is still here.
    this.last = null;
    this.gap = null; // Why the next sample does not go on from the last one.
    this.paused = null;
    this.problem = null;
  }

  // The masks of these units, for each control register.
  masks(units) {
    return this.map.controls.map((_, control) => units.reduce((all, one) => all | (one.control === control ? one.mask : 0), 0));
  }

  async tell(script) {
    const answer = await this.esp.within(this.esp.send(script));
    if (!answer.startsWith('0')) throw new Error(`OpenOCD could not reach the cache counters. ${answer.slice(2).trim()}`.trim());
    return answer.slice(2).trim();
  }

  // The control registers and the counters, all in one go. OpenOCD looks at the state in the same
  // script, so a chip that is halted is not read. `always` reads it all the same, to clean up.
  async read(always = false) {
    const { cores, controls, reads } = this.map;
    const places = [...controls.map(({ address }) => [address, 1]), ...reads].map(([address, count]) => `${hex(address)} ${count}`).join(' ');
    const at = now();
    const text = await this.tell(`if {[lsearch {${cores.join(' ')}} [target current]] < 0} { set out other } elseif {${always ? 0 : 1} && [[target current] curstate] ne "running"} { set out halted } `
      + `else { set out {}; foreach {at count} {${places}} { append out " " [read_memory $at 32 $count] } }; set out`);
    if (text === 'halted' || text === 'other') return { state: text };
    const all = text.split(/\s+/).map(Number);
    if (all.length !== controls.length + CacheCounters.size(this.map) || !all.every((one) => Number.isInteger(one) && one >= 0 && one < 2 ** 32)) throw new Error('OpenOCD gave no values for the cache counters.');
    return { at, took: now() - at, controls: all.slice(0, controls.length), values: all.slice(controls.length) };
  }

  // How large the caches are. The counters are worth as much without it.
  async measure() {
    try {
      const all = await this.tell(`set out {}; foreach at {${this.map.caches.map(({ address }) => hex(address)).join(' ')}} { append out " " [read_memory $at 32 2] }; set out`);
      const values = all.split(/\s+/).map(Number);
      this.caches = this.map.caches.map((_, index) => CacheCounters.geometry(values[2 * index], values[2 * index + 1]));
    } catch (error) {
      if (/did not answer in time/.test(error.message)) throw error;
    }
  }

  // Changes the watched bits of one control register from one value to another. It looks, writes and
  // looks again in one script, and writes nothing if the app has changed them in the meantime. The bits that
  // clear counters are left out.
  async change(index, from, to) {
    const { address, clear } = this.map.controls[index];
    const watched = this.masks(this.map.units)[index];
    const said = await this.tell(`set now [read_memory ${hex(address)} 32 1]; if {($now & ${hex(watched)}) != ${hex(from)}} { set out changed } `
      + `else { write_memory ${hex(address)} 32 [format 0x%x [expr {($now & ${hex(~(clear | watched) >>> 0)}) | ${hex(to)}}]]; `
      + `set now [read_memory ${hex(address)} 32 1]; if {($now & ${hex(watched)}) == ${hex(to)}} { set out done } else { set out stuck } }`);
    if (said === 'stuck') throw new Error('The control register of the cache counters did not take the new value.');
    if (!/^(changed|done)$/.test(said)) throw new Error('OpenOCD gave no value for the control register of the cache counters.');
    return said === 'done';
  }

  async enable() {
    for (const [index, mask] of this.masks(this.map.units).entries()) {
      this.owned[index] = mask;
      if (await this.change(index, 0, mask)) continue;
      this.owned[index] = 0;
      throw new Error('The app has just begun to use the cache counters itself.');
    }
    const { state, controls } = await this.read(true);
    if (state || !this.holds(controls)) throw new Error('The chip did not switch its cache counters on.');
  }

  holds(controls) {
    return this.owned.every((mask, index) => (controls[index] & mask) === mask);
  }

  get own() {
    return this.owned.some(Boolean);
  }

  // Clears the counters, which would stop at their end. Nobody else uses them, since this page has
  // switched them on. If the app has changed the bits in the meantime, nothing is written.
  async clear() {
    for (const [index, mask] of this.owned.entries()) {
      const { address, clear } = this.map.controls[index];
      const said = await this.tell(`set now [read_memory ${hex(address)} 32 1]; if {($now & ${hex(mask)}) != ${hex(mask)}} { set out changed } `
        + `else { write_memory ${hex(address)} 32 [format 0x%x [expr {($now & ${hex(~clear >>> 0)}) | ${hex(mask * 2 ** 16)}}]]; set out done }`);
      if (said !== 'done') return;
      // From here on lower values are no work of somebody else, also if nothing can be read below.
      if (this.last) this.last = { ...this.last, values: this.last.values.map(() => 0) };
      this.interrupt(cleared);
    }
    const { at, took, state, values } = await this.read();
    if (state) return this.wait(state);
    this.last = { at, took, values, gap: cleared };
    this.gap = null;
    this.samples.push(this.last);
  }

  // Whether a counter went back. After an own clear the last sample is a new one, so somebody else
  // has cleared them, or a reset.
  fell(values) {
    return Boolean(this.last) && values.some((one, index) => one < this.last.values[index]);
  }

  // Leaves the counters to the app, except those with a bit in `keep`.
  give(keep = this.owned.map(() => 0)) {
    this.owned = keep;
    this.given = true;
  }

  // Switches off what was switched on here, and says whether that is sure. Bits that somebody else
  // has changed or uses in the meantime are left alone, and `left` tells of those that are on.
  async release() {
    if (!this.own && !this.given) return true;
    try {
      const { state, controls, values } = await this.read(true);
      if (state) return false;
      if (this.fell(values)) this.give();
      this.left = this.given && this.masks(this.map.units).some((mask, index) => controls[index] & mask & ~this.owned[index]);
      for (const [index, mask] of this.owned.entries()) {
        const found = controls[index] & mask;
        if (mask && (found === 0 || (found === mask && await this.change(index, mask, 0)))) this.owned[index] = 0;
      }
      return !this.own;
    } catch (error) {
      // After this the answers of OpenOCD are out of step, and the session has to end.
      if (/did not answer in time/.test(error.message)) throw error;
      return false;
    }
  }

  // Looks who uses the counters and switches them on if nobody does. This is part of a turn.
  async open() {
    const { state, controls, values } = await this.read();
    if (state === 'halted') throw new Error('The target is halted. Press Resume first, since the counters only count while the app runs.');
    if (state) throw new Error(`Select the core ${this.map.cores[0]} in OpenOCD first.`);
    const { units } = this.map;
    // Those that the app uses already are only read.
    const active = units.filter((one) => controls[one.control] & one.mask);
    this.units = (active.length > 0 ? active : units).map((one) => units.indexOf(one));
    if (active.length > 0) return;
    await this.enable();
    // They keep what an earlier run counted, and one that is full would stand still.
    if (values.some((one) => one > nearly)) await this.clear();
  }

  async start() {
    try {
      await this.esp.ask(async () => {
        await this.open();
        await this.measure();
      });
    } catch (error) {
      this.on = false;
      const clean = this.esp.problem ? !this.own : await this.esp.ask(() => this.release()).catch(() => false);
      throw clean ? error : new Error(`${error.message} ${CacheMonitor.unsure}`);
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
    this.timer = setTimeout(() => {
      this.esp.ask(() => this.sample()).catch(async (error) => {
        if (!this.on) return;
        this.on = false;
        this.problem = error.message;
        if (this.esp.problem || !await this.esp.ask(() => this.release()).catch(() => false)) this.problem += this.own ? ` ${CacheMonitor.unsure}` : '';
        else if (this.left) this.problem += ` ${CacheMonitor.shared}`;
      }).finally(() => this.plan());
    }, Math.max(0, this.due - performance.now()));
  }

  // A command or a halt came in between, so the next sample begins anew.
  interrupt(why) {
    this.gap ??= why;
  }

  wait(why) {
    this.paused = paused[why];
    this.interrupt(paused[why]);
  }

  async sample() {
    if (!this.on) return;
    let found = await this.read();
    // This is traffic of the page and part of no command.
    this.esp.collect();
    if (found.state) return this.wait(found.state);
    if (this.own && !this.holds(found.controls)) {
      const watched = this.masks(this.map.units);
      if (found.values.every((one) => one === 0) && found.controls.every((one, index) => (one & watched[index]) === 0)) {
        // A reset clears the counters and switches them off.
        this.interrupt('the chip was reset');
        if (this.last) this.last = { ...this.last, values: found.values };
        await this.enable();
        found = await this.read();
        if (found.state) return this.wait(found.state);
      } else this.give(this.owned.map((mask, index) => ((found.controls[index] & mask) === mask ? mask : 0)));
    }
    const on = this.masks(this.units.map((index) => this.map.units[index]));
    if (on.some((mask, index) => (found.controls[index] & mask) !== mask)) return this.wait('off');
    this.paused = null;
    const { at, took, values } = found;
    const next = { at, took, values };
    if (this.fell(values)) {
      // The app uses the counters too, so they are left to it.
      this.give();
      this.interrupt('the counters were cleared');
    }
    if (this.last && this.gap) next.gap = this.gap;
    this.gap = null;
    this.last = next;
    this.samples.push(next);
    if (this.map.units.every((one) => this.owned[one.control] & one.mask) && values.some((one) => one > nearly)) await this.clear();
    if (this.samples.length > kept) {
      this.samples.splice(0, kept / 10);
      this.first += kept / 10;
      this.samples[0] = { ...this.samples[0], gap: 'the page did not ask for a while' };
    }
    return undefined;
  }

  async stop() {
    this.on = false;
    clearTimeout(this.timer);
    const clean = await this.esp.ask(() => this.release()).catch(() => false);
    if (!clean) this.problem = CacheMonitor.unsure;
    else if (this.left) this.problem = CacheMonitor.shared;
    return clean;
  }

  // The samples that the page does not have yet. They are kept until it says how many of this run it
  // has `seen`, since an answer can get lost on its way.
  report({ run, seen } = {}) {
    if (!this.started) return null;
    if (run === this.run && Number.isInteger(seen)) this.first += this.samples.splice(0, Math.max(0, seen - this.first)).length;
    const { target, on, own, units, caches, problem, first, samples } = this;
    return { run: this.run, target, on, own, units, caches, paused: this.paused, problem, first, samples };
  }
}
CacheMonitor.unsure = 'The cache counters may still be on. A reset of the chip switches them off.';
CacheMonitor.shared = 'The app began to use the cache counters too, so ESP Debug Lab left them on.';

module.exports = { CacheMonitor };
