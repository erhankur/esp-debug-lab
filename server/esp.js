// Lets Espressif's OpenOCD debug a real chip and records what crosses the USB cable. The
// chip is found by Espressif's own script and handled by their own configuration. ESP Debug Lab
// reads the adapter's log and OpenOCD's log, and sends the commands that OpenOCD's help lists.
'use strict';
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { LogReader, Traffic } = require('../web/esp-traffic.js');
const EspMap = require('../web/esp-map.js');
const { OpenOcd, delay, freePort } = require('./openocd.js');
const { CacheMonitor } = require('./cache.js');

const hex = (value) => `0x${value.toString(16).padStart(8, '0')}`;
const several = (number, what) => `${number} ${what}${number === 1 ? '' : 's'}`;
const damaged = 'OpenOCD could not put the code in the RAM back, so the target stays halted. Press Reset and run.';
const now = () => Number(process.hrtime.bigint() / 1000n);
// The commands that OpenOCD's help lists. A command has as many words as its place in the
// tree is deep, and what follows is its usage. Text belongs to the command above it.
function readHelp(text) {
  const all = [];
  let last = null;
  for (const line of text.split('\n')) {
    const words = line.trim();
    if (!words) continue;
    const indent = line.length - line.trimStart().length;
    if (last && indent >= last.indent + 6) {
      const part = indent >= last.indent + 10 && !last.text ? 'usage' : 'text';
      last[part] = `${last[part]} ${words}`.trim();
      continue;
    }
    const parts = words.split(' ');
    const depth = indent / 2 + 1;
    last = { indent, name: parts.slice(0, depth).join(' '), usage: parts.slice(depth).join(' '), text: '' };
    all.push(last);
  }
  return all.map(({ name, usage, text: about }) => ({ name, usage, text: about }));
}

// Every command of OpenOCD's help is passed on, those that write included. The checks keep a
// typing mistake from ending the recording. They are no wall, since OpenOCD can run scripts.
function checkCommand(text, known) {
  // Spaces inside braces or quotes can belong to the name of a file.
  const typed = String(text ?? '').trim();
  const command = /[{"]/.test(typed) ? typed : typed.replace(/ +/g, ' ');
  const [first] = command.split(' ');
  if (!command) throw new Error('Type a command first.');
  if (/[[\]$;\\\x00-\x1f\x7f]/.test(command)) throw new Error('Send one command at a time, without [ ] $ ; or \\.');
  let open = 0;
  for (const one of command) {
    open += { '{': 1, '}': -1 }[one] ?? 0;
    if (open < 0) break;
  }
  if (open !== 0) throw new Error('The braces { } in this command do not match.');
  if (/^(shutdown|exit)$/.test(first)) throw new Error('Use End session or End and resume at the top for this.');
  if (/^(log_output|espusbjtag)$/.test(first)) throw new Error('ESP Debug Lab reads both logs itself, so they stay where they are.');
  if (/\briscv_trace (start|stop)\b/.test(command)) throw new Error('Use the Instruction trace tab for this, so that ESP Debug Lab knows about the trace and shows it.');
  if (/^debug_level (?![234]$)/.test(command)) throw new Error('Use level 2, 3 or 4. Below 2, OpenOCD does not say what ESP Debug Lab needs to know.');
  if (!known.has(first)) throw new Error(`OpenOCD's help knows no command ${first}.`);
  return command;
}

// Running the chip is quick. Flash and files can take minutes.
const patience = (command) => (/^(halt|step|resume|reset)\b/.test(command) ? undefined : 240000);

const execute = (file, options, time) => new Promise((resolve, reject) => {
  execFile(file, options, { encoding: 'utf8', timeout: time, maxBuffer: 1 << 24 }, (error, output, errors) => {
    if (error) reject(Object.assign(error, { said: errors.trim().split('\n').at(-1) }));
    else resolve(output);
  });
});

// The Python that belongs to the package, and where the package keeps its files. The
// command of the package is a small Python program, so its first line names that Python.
async function installed() {
  const program = (process.env.ESP_OPENOCD ?? 'openocd-esp32').replace(/^~(?=\/)/, os.homedir());
  if (fs.statSync(program, { throwIfNoEntry: false })?.isDirectory()) return built(path.resolve(program));
  const missing = 'ESP Debug Lab needs Espressif\'s OpenOCD, the Python package openocd-esp32, on PATH. ESP_OPENOCD can name the command.';
  const file = path.isAbsolute(program) ? program : (await execute('/usr/bin/which', [program], 5000).catch(() => { throw new Error(missing); })).trim();
  const python = fs.existsSync(file) && /^#!(\S*python\S*)/.exec(fs.readFileSync(file, 'latin1').slice(0, 300))?.[1];
  if (!python) throw new Error(missing);
  const scripts = (await execute(python, ['-c', 'import openocd_esp32; print(openocd_esp32.get_scripts_path())'], 10000)).trim();
  return { file, python, scripts, detect: path.join(scripts, '..', 'espressif', 'tools', 'esp_detect_config.py') };
}

// OpenOCD that was built and not installed as a package, in its source tree after make or in
// the folder that make install wrote. It does not know where its scripts are, so it is told.
async function built(folder) {
  const first = (...names) => names.map((name) => path.join(folder, name)).find((one) => fs.existsSync(one));
  const file = first('src/openocd', 'bin/openocd');
  const scripts = first('tcl', 'share/openocd/scripts');
  const detect = first('tools/esp_detect_config.py', 'share/openocd/espressif/tools/esp_detect_config.py');
  if (!file || !scripts || !detect) throw new Error(`ESP_OPENOCD names ${folder}, which has no built OpenOCD. It can be a source tree after make, with src/openocd, tcl and tools/esp_detect_config.py, or the folder that make install wrote.`);
  const python = (await execute('/usr/bin/which', ['python3'], 5000).catch(() => '')).trim();
  if (!python) throw new Error('OpenOCD from a folder needs python3 on PATH to look for chips.');
  return { file, python, scripts, detect, own: ['-s', scripts] };
}

// OpenOCD drives the USB port of a chip and an ESP USB Bridge with the same code, so both can be recorded.
const adapters = new Set(['esp_usb_jtag', 'esp_usb_bridge']);

// The boards that the script found and that this page can show.
async function find(place) {
  let answer;
  try {
    answer = JSON.parse(await execute(place.python, [place.detect, '-c', path.join(place.scripts, 'esp-config.json'), '-b', place.file, ...(place.own ? ['-s', place.scripts] : []), '-d', '1'], 20000));
  } catch (error) {
    throw new Error(`Espressif's script could not look for chips. ${error.said || error.message}`);
  }
  return (answer.boards ?? []).filter((one) => adapters.has(one.interface) && !one.config_files.some((name) => name.includes('lpcore'))
    // The names come from a program and go to another one, so they must be what they claim.
    && one.config_files.every((name) => /^[\w-]+\/[\w.-]+\.cfg$/.test(name) && fs.existsSync(path.join(place.scripts, name)))
    && /^usb:\/\/\d+-[\d.]+$/.test(one.location))
    .map(({ name, target, config_files: files, location }) => ({ name, target, files, location: location.slice(6) }));
}

const logLine = /^(Debug|Info |Info|Warn |Warn|Error|User ) *: (?:(\d+) (\d+) ([\w.-]+):(\d+) (\w+)\(\): ?)?(.*)$/;
// These lines describe single bits and queues, and there are ten times more of them than
// of all others together.
const dull = /^Debug: \d+ \d+ (bitq|core|interface|commands|queue)\.c:/;
const usbGone = /LIBUSB_ERROR_(NO_DEVICE|IO|PIPE|NOT_FOUND)|usb (sent|received) .*error|device (disconnected|not found)/i;
// The USB port of the chip itself goes away for a moment at every reset by its button. OpenOCD finds it again, or says this.
const portGone = /failed to revive USB/;

// OpenOCD puts a small program into the RAM of the app for a trace. ESP-IDF allows that only if a debugger was there at boot.
const locked = (answer) => (/Failed to write memory[^]*progbuf startup failed[^]*Failed to write stub jumper/.test(answer) ? 'OpenOCD could not write its trace code into the RAM of the app. ESP-IDF protects this RAM if the app was started without the debugger. Press Reset and run, then start the trace again.' : null);

// All cores halt together, and OpenOCD goes on to show the one it had. After the chip ran, this
// goes to the core that hit the breakpoint, or else to the first one. A core that somebody chose
// stays until the chip runs again, and a step is not enough for that.
const follow = 'if {[[target current] curstate] ne "running" && [[target current] debug_reason] ne "single-step" && [llength [target names]] > 1} { set to [lindex [target names] 0]; '
  + 'foreach one [target names] { if {[$one curstate] eq "halted" && [string match "*point*" [$one debug_reason]]} { set to $one; break } }; targets $to }; ';

// The efuses with the revision of the chip, the first word and how many, from esptool.
const fuses = {
  esp32c2: [0x60008844, 1], esp32c3: [0x60008850, 3], esp32c5: [0x600b484c, 1], esp32c6: [0x600b0850, 1], esp32c61: [0x600b484c, 1],
  esp32h2: [0x600b0850, 1], esp32h21: [0x600b4058, 1], esp32h4: [0x600b1850, 1], esp32p4: [0x5012d04c, 1], esp32s31: [0x2071505c, 1],
};

// The registers of a core in the order in which ESP-IDF saves them.
const frameOrder = 'pc ra sp gp tp t0 t1 t2 fp s1 a0 a1 a2 a3 a4 a5 a6 a7 s2 s3 s4 s5 s6 s7 s8 s9 s10 s11 t3 t4 t5 t6';

class Esp extends OpenOcd {
  constructor(place) {
    super();
    this.place = place;
    this.lines = [];
    this.level = 2; // How much OpenOCD logs. It starts with 2, and debug_level changes it.
    this.asking = false; // Whether the page asks something for itself.
    this.spoken = []; // Everything that OpenOCD printed and the page does not have yet.
    this.log = new LogReader();
    this.heard = 0;
    this.folder = fs.mkdtempSync(path.join(os.tmpdir(), 'esp-debug-lab-esp-'));
    this.state = { running: true, pc: null };
    this.points = { list: [], watched: 0, triggers: null };
    this.watches = [];
    this.yours = new Set(); // The addresses of those that a command of the reader has set.
    this.hunt = null; // The search with a watchpoint of its own, see writer.js.
    this.traces = 0;
    this.counted = false; // Whether OpenOCD has counted the triggers of the chip.
    this.trace = null; // The file of the hardware trace that OpenOCD has started and not stopped.
    this.cache = null; // What watches the cache counters, once it was asked for.
    this.variables = null; // What watches variables of the app, also while its start can still fail.
  }

  async start(board) {
    const port = await freePort();
    const started = now();
    // OpenOCD waits until somebody reads its adapter log, so the reader comes first.
    const pipe = this.pipe = path.join(this.folder, 'usb');
    execFileSync('/usr/bin/mkfifo', ['-m', '600', pipe]);
    // A file is read on another thread, which can be late on a busy computer. A socket is read
    // here, so what is in the pipe comes before the next turn. Open for both ways, it has no end.
    this.reader = new net.Socket({ fd: fs.openSync(pipe, fs.constants.O_RDWR | fs.constants.O_NONBLOCK), readable: true, writable: false });
    this.reader.setEncoding('latin1');
    this.reader.on('error', () => {});
    this.reader.on('data', (part) => {
      const t = now();
      this.heard = t;
      this.log.add(part, t);
    });
    // OpenOCD calls jtag_init when the adapter is open and before it looks for the chip. This is
    // the first moment at which it offers the log.
    const openocd = this.run(this.place.file, [...this.place.own ?? [], ...board.files.flatMap((name) => ['-f', name]), '-c', `adapter usb location ${board.location}`,
      '-c', `rename jtag_init lab_jtag_init; proc jtag_init {} { espusbjtag log {${pipe}}; lab_jtag_init }; list`,
      '-c', `bindto 127.0.0.1; gdb port disabled; telnet port disabled; tcl port ${port}`], 'Espressif\'s OpenOCD could not be started.', () => this.whyEnded());
    for (const stream of [openocd.stdout, openocd.stderr]) {
      let rest = '';
      stream.setEncoding('utf8').on('data', (part) => {
        const lines = (rest + part).split('\n');
        rest = lines.pop();
        const t = now();
        this.heard = t;
        for (const text of lines) {
          if (!text) continue;
          // The adapter's serial number is the chip's address, which nobody needs to see.
          if (this.isShown(text)) this.note(text.replace(/serial \(.*?\)/, 'serial (not shown)'));
          if (!dull.test(text)) this.hear(text, t);
        }
      });
    }
    this.socket = await this.within(this.reach(port));
    this.listen();
    await this.quiet();
    this.asking = true;
    const facts = await this.within(this.send('set out {}; foreach one [jtag names] { if {[jtag tapisenabled $one]} { lappend out $one } }; '
      + 'if {[catch {[target current] cget -tap} tap]} { set tap [[target current] cget -chain-position] }; set dogs {}; foreach one [info procs *wdt_disable] { append dogs [info body $one] }; '
      + 'set facts "[lsearch $out $tap] [llength $out] $dogs"'));
    const [, place, taps, body] = /^0 (-?\d+) (\d+) ?(.*)$/s.exec(facts) ?? [];
    this.watchdogs = [...new Set([...(body ?? '').matchAll(/\bmww\s+(0x[0-9a-f]+)/gi)].map((one) => parseInt(one[1], 16)))];
    this.wires = { lead: Math.max(0, Number(place ?? 0)), tail: Math.max(0, Number(taps ?? 1) - Number(place ?? 0) - 1), watchdogs: this.watchdogs };
    this.traffic = new Traffic(this.wires);
    const text = this.lines.map((one) => one.text).join('\n');
    this.version = /^Open On-Chip Debugger (.+)$/m.exec(text)?.[1] ?? null;
    // The bridge does not follow the speed that OpenOCD sets, so its own speed counts.
    const [, base] = /Base speed (\d+)KHz/i.exec(text) ?? [];
    this.target = board.target;
    this.builtin = board.files.some((name) => name.includes('builtin'));
    this.base = Number(base) || null;
    this.readSpeed(text);
    // OpenOCD answers only after it has examined the chip, so all of that is here now.
    await this.quiet();
    const mine = this.log.take();
    const recording = this.describe('connect', mine, this.words(this.lines.splice(0), ''), mine[0]?.t ?? started, mine.at(-1)?.t ?? now());
    this.notified = (await this.within(this.send('if {[catch {tcl notifications on}]} { tcl_notifications on }'))).startsWith('0');
    await this.look();
    const help = await this.within(this.send('help'));
    if (!help.startsWith('0')) throw new Error('OpenOCD did not list its commands.');
    this.commands = readHelp(help.slice(2));
    this.known = new Set(this.commands.map((one) => one.name.split(' ')[0]));
    const registers = await this.listRegisters();
    await this.quiet();
    this.asking = false;
    return { registers, commands: this.commands, board: board.name, target: board.target, files: board.files, version: this.version, took: now() - started, state: this.state, speed: this.speed, recording, log: this.takeLog() };
  }

  readSpeed(text) {
    const set = [...text.matchAll(/(?:clock|adapter) speed:? (\d+) kHz/gi)].at(-1)?.[1];
    if (this.builtin && set) this.speed = Number(set);
    else this.speed ??= this.base;
  }

  turned(text) {
    super.turned();
    if (/ (running|resumed)|reset/.test(text)) this.ran = true;
    if (/^type target_reset/.test(text)) this.fell = true;
    this.variables?.interrupt('the chip has changed its state');
  }

  // Changes that nobody asked for, such as a breakpoint of the program or a reset.
  hear(text, t) {
    this.lines.push({ t, text });
    if (portGone.test(text) || (!this.builtin && usbGone.test(text))) this.fail('The USB connection to the chip was lost. Check the cable, then start the session again.');
    if (this.traffic && /^Info .*esp_usb_jtag: Device found/.test(text)) this.ask(() => this.logAgain()).catch(() => {});
    // The app runs from its start, and it can be another one.
    if (/Hart unexpectedly reset/.test(text)) {
      this.turned('reset');
      Object.assign(this, { fits: null, other: false });
      if (this.hunt) this.hunt.lost = true;
      // Each core says it.
      if (!this.due) {
        this.due = true;
        this.ask(async () => {
          this.due = false;
          // OpenOCD notices only at the stop that the reset has ended the trace.
          if (this.trace) await this.settle((await this.record('esp riscv_trace stop')).failed);
          if (!this.hunt) for (const text of await this.recover()) this.note(text);
        }).catch(() => {});
      }
    }
    if (/RISC-V trace capture to .* was dropped|OpenOCD capture\. The capture is lost/.test(text)) this.trace = null;
    if (/Target halted, PC=/i.test(text)) this.state = { ...this.state, running: false };
    // OpenOCD counts them once, when it first needs one.
    const [, triggers] = /Found (\d+) triggers/.exec(text) ?? [];
    if (triggers) this.points = { ...this.points, triggers: Number(triggers) };
    if (this.lines.length > 200000) this.lines.splice(0, 100000);
  }

  // OpenOCD has opened the port again after a reset, but not the log of its traffic. Between two
  // commands the TAPs are in the same state as at the start, so the traffic can be read from there.
  async logAgain() {
    this.collect();
    await this.within(this.send(`espusbjtag log {${this.pipe}}`));
    this.traffic = new Traffic(this.wires);
  }

  // The OpenOCD log shows what OpenOCD would print without this page. What the page asks for
  // itself stays out, but not a warning or an error.
  isShown(text) {
    // The search for hotspots waits for a function that may never be called, so this is no error.
    if (this.sampling === 'calls' && /timed out while waiting for target halted/.test(text)) return false;
    if (this.sampling) return /^(Warn |Error)/.test(text);
    if (this.asking) return /^(Info |Warn |Error)/.test(text) && !text.includes('Target Notification output');
    return !(this.command && text.endsWith(`script_debug(): command - capture ${this.command}`));
  }

  note(text) {
    if (this.spoken.length >= 500000) this.spoken.splice(0, 100000, 'ESP Debug Lab left out 100000 lines here, since there were too many at once.');
    this.spoken.push(text);
  }

  // The page collects the log piece by piece, so each line is handed out once.
  takeLog() {
    return this.spoken.splice(0);
  }

  whyEnded() {
    const said = this.lines.map((one) => logLine.exec(one.text)).filter((one) => one?.[1] === 'Error').map((one) => one[7]);
    const busy = said.some((one) => /LIBUSB_ERROR_(ACCESS|BUSY)|could not find or open device|not found|unable to open/i.test(one));
    return `OpenOCD has ended. ${said.at(-1) ?? ''}${busy ? ' Another program, such as a second OpenOCD, may be using the adapter.' : ''}`.trim();
  }

  // OpenOCD writes both logs before it answers, so what is still on its way is here soon.
  async quiet() {
    for (let left = 200; left > 0; --left) {
      const before = this.heard;
      await delay(6);
      // On a busy computer the timer can come before traffic that already waits to be read.
      await new Promise(setImmediate);
      if (this.heard === before) return;
    }
  }

  // Asks OpenOCD what it knows. This sends nothing to the chip.
  async look() {
    this.changed = false;
    const answer = await this.within(this.send(`${this.ran ? follow : ''}set state [[target current] curstate]; if {$state eq "halted"} { append state " [lindex [reg pc] 2]" }; `
      + 'if {[llength [target names]] > 1} { append state " core [lsearch [target names] [target current]]" }; set state'));
    const [, state, pc, core] = /^0 (\w+)(?: (0x\w+))?(?: core (\d+))?/.exec(answer) ?? [];
    this.state = { running: state === 'running', known: /^(running|halted)$/.test(state ?? ''), name: state ?? 'unknown', pc: pc ? parseInt(pc, 16) : null, core: core ? Number(core) : null };
    if (this.state.known) this.ran = this.state.running;
    return this.state;
  }

  // The names of the registers that this core has. OpenOCD lists them without asking the chip.
  async listRegisters() {
    const text = await this.within(this.send('reg'));
    return [...text.matchAll(/^\(\d+\) (\S+) \(\/\d+\)/gm)].map((one) => one[1]);
  }

  // The breakpoints that OpenOCD keeps. Asking for them sends nothing to the chip.
  async lookForPoints() {
    const text = await this.within(this.send('bp'));
    const watched = await this.within(this.send('wp'));
    const list = [...text.matchAll(/(Hardware|Software) breakpoint\(IVA\): addr=(0x\w+), len=0x(\w+)(?:, orig_instr=0x(\w+))?/g)]
      .map(([, kind, address, size, old]) => ({ hard: kind === 'Hardware', address: parseInt(address, 16), size: parseInt(size, 16), ...(old && { old: parseInt(old, 16) }) }));
    this.watches = [...watched.matchAll(/address: (0x\w+), len: 0x(\w+), r\/w\/a: (\w)/g)].map(([, address, size, way]) => ({ address: parseInt(address, 16), size: parseInt(size, 16), way }));
    this.points = { ...this.points, list, watched: this.watches.length };
    this.yours = new Set([...list, ...this.watches].map((one) => one.address).filter((one) => this.yours.has(one)));
    return this.points;
  }

  // A reset takes every breakpoint out of the chip, but OpenOCD keeps it in its list. The script `off`
  // clears the list, and `on` sets those of the reader in hardware again. One in software has lost its
  // place, since the code is loaded anew, and ESP-IDF sets one where the app crashed. To remove one in
  // software, OpenOCD writes the old instruction, so what the RAM holds by now is put back.
  // ESP-IDF can have locked the RAM, but not for the system bus.
  anew() {
    const { list } = this.points;
    // OpenOCD moves a breakpoint into flash if no trigger is free, but not a watchpoint.
    const hard = [...this.watches.map(({ address, size, way }) => ({ address, kind: 'wp', rest: `${size} ${way}` })),
      ...list.filter((one) => one.hard).map(({ address, size }) => ({ address, kind: 'bp', rest: `${size} hw` }))];
    const soft = list.filter((one) => !one.hard);
    const mine = hard.filter((one) => this.yours.has(one.address));
    const off = [
      'set lab_set 0; set lab_off 0; set lab_bad 0',
      ...hard.map((one) => `catch {r${one.kind} ${hex(one.address)}}`),
      ...(soft.length ? ['catch {set order [riscv mem_access]; riscv mem_access sysbus progbuf}'] : []),
      ...soft.map(({ address, size }) => `if {![catch {set now [read_memory ${hex(address)} 16 ${size / 2}]; rbp ${hex(address)}}]} {incr lab_off; `
        + `if {$now ne {${size === 2 ? '0x9002' : '0x73 0x10'}} && [catch {write_memory ${hex(address)} 16 $now}]} {set lab_bad 1}}`),
      ...(soft.length ? ['catch {eval riscv mem_access $order}'] : []),
    ].join('; ');
    const on = mine.map((one) => `if {![catch {${one.kind} ${hex(one.address)} ${one.rest}}]} {incr lab_set}`).join('; ');
    return { off, on, mine: mine.map((one) => one.address), soft: soft.length };
  }

  // What the two scripts have done.
  async done({ mine, soft }) {
    const answer = await this.within(this.send('list $lab_set $lab_off $lab_bad'));
    const [set, off, bad] = (/(\d+) (\d+) (\d+)\s*$/.exec(answer) ?? []).slice(1).map(Number);
    return [
      set && `ESP Debug Lab set ${several(set, 'hardware trigger')} again after the reset.`,
      mine.length > set && `ESP Debug Lab could not set ${several(mine.length - set, 'hardware trigger')} again after the reset.`,
      off && `ESP Debug Lab removed ${several(off, 'software breakpoint')}, since the reset loads the RAM anew.`,
      soft > off && `ESP Debug Lab could not remove ${several(soft - off, 'software breakpoint')} after the reset.`,
      bad && damaged,
    ].filter(Boolean);
  }

  // After a reset that this page did not do itself.
  async recover() {
    const { list, watched } = await this.lookForPoints();
    if (list.length + watched === 0) return [];
    const { running } = await this.look();
    const anew = this.anew();
    const { failed } = await this.record(`halt; ${anew.off}; ${anew.on}; if {${Number(running)} && !$lab_bad} {resume}`);
    const said = failed ? ['ESP Debug Lab could not set the breakpoints again after the reset.'] : await this.done(anew);
    await this.lookForPoints();
    return said;
  }

  // OpenOCD writes an ebreak for a software breakpoint and does not look whether it got there.
  // In memory that cannot be written, such as flash, the program would never stop at it.
  async verify(recorded) {
    const [, address, size] = /^bp (\w+) ([24])$/.exec(recorded.command) ?? [];
    if (!address || recorded.failed) return recorded;
    const wanted = size === '2' ? [0x9002] : [0x0073, 0x0010];
    const { failed, answer } = await this.record(`read_memory ${address} 16 ${wanted.length}`);
    const found = answer.split(' ').map((one) => parseInt(one, 16));
    if (!failed && wanted.every((one, index) => found[index] === one)) return recorded;
    const back = await this.record(`rbp ${address}`);
    const text = back.failed ? `The breakpoint at ${address} could not be found in memory, and OpenOCD could not remove it. It may still be there.`
      : `The breakpoint at ${address} did not get into memory, so it was taken back. Flash and ROM need a hardware breakpoint.`;
    return { ...recorded, failed: true, output: [{ level: 'Error', text }, ...recorded.output] };
  }

  // The traffic since the last call. OpenOCD looks at the chip ten times a second, so most
  // of what comes between two commands is that.
  collect() {
    return this.traffic.take(this.log.take());
  }

  // The transfers until this time. What comes later belongs to the next look of OpenOCD.
  upTo(t) {
    const all = this.log.take();
    const after = all.findIndex((one) => one.t > t);
    if (after >= 0) this.log.entries.unshift(...all.splice(after));
    return all;
  }

  describe(command, mine, output, begin, end) {
    const { entries, items, groups } = this.traffic.take(mine);
    for (const entry of entries) entry.t = Math.min(entry.t, end) - begin;
    // The time of day at which it began puts it between the lines of the app.
    return { command, at: Date.now() - Math.round((now() - begin) / 1000), kind: 'timing', time: end - begin, output, entries, items, groups, speed: this.speed };
  }

  // `return` in a script would look like a failure to `catch`, so scripts end with a value.
  // Another `script` can run under the name of the command.
  async record(command, shown = false, script = command) {
    const { level } = this;
    const details = level > 2;
    this.cache?.interrupt('a command was sent');
    this.variables?.interrupt('a command was sent');
    await this.quiet();
    const rest = this.collect();
    this.collect();
    this.lines.length = 0;
    const begin = now();
    this.asking = !shown;
    this.command = script;
    await this.within(this.begin(script), patience(command));
    const end = now();
    await this.quiet();
    const lines = this.lines.splice(0);
    const mine = this.upTo(end + 1000);
    this.asking = true;
    const answer = await this.within(this.result());
    this.readSpeed(`${lines.map((one) => one.text).join('\n')}\n${answer}`);
    const recording = this.describe(command, mine, this.words(lines, answer.slice(2)), begin, end);
    return {
      ...recording,
      kind: details ? 'details' : 'timing',
      level,
      failed: answer.startsWith('1'),
      answer: answer.slice(2).trim(),
      ...(details && this.join(recording.entries, lines)),
      polls: { looks: rest.items.filter((one) => one.register === 'dmstatus' && !one.write).length, trips: rest.entries.filter((one) => one.way === 'out').length },
    };
  }

  // The lines of OpenOCD's detailed log, each with the number of transfers before it. The two
  // logs are joined by counting, since OpenOCD's log names each transfer as well. If the
  // counts differ, nothing is placed.
  join(entries, lines) {
    const messages = [];
    let before = 0;
    for (const { text } of lines) {
      const found = logLine.exec(text);
      if (!found?.[4]) continue;
      if (/^esp_usb_jtag: (sent \d+ bytes|In ep: received)/.test(found[7])) ++before;
      else if (found[4] !== 'esp_usb_jtag.c') messages.push({ before, file: found[4], line: Number(found[5]), function: found[6], text: found[7] });
    }
    // One line "In ep" can stand for several transfers of one answer.
    const heads = [...entries.keys()].filter((index) => entries[index].way === 'out' || entries[index - 1]?.way !== 'in');
    const placed = before === heads.length;
    return { placed, messages: placed ? messages.map((one) => ({ ...one, before: heads[one.before] ?? entries.length })) : messages.map(({ before: _, ...one }) => one) };
  }

  words(lines, answer) {
    // From level 3 on, OpenOCD also logs each answer as a line of the kind User. That is only a copy.
    const log = lines.map((one) => logLine.exec(one.text)).filter((one) => one && !/^(Debug|User )$/.test(one[1]))
      .map((one) => ({ level: one[1].trim(), text: one[7].trim() })).filter((one) => !/^accepting 'tcl'|^dropped 'tcl'/.test(one.text));
    const levels = new Map(log.map((one) => [one.text, one.level]));
    const said = answer.split('\n').map((text) => ({ level: levels.get(text.trim()) ?? 'User', text: text.trimEnd() }));
    // The adapter's serial number is the chip's address, which nobody needs to see here.
    const answered = new Set(said.map((one) => one.text.trim()));
    const others = log.filter((one, index) => !answered.has(one.text) && log.findIndex((other) => other.text === one.text) === index);
    return [...said, ...others].filter((one) => one.text && !/serial \(/.test(one.text));
  }

  // One command at a time, so that everything recorded belongs to it.
  ask(work) {
    const result = this.turn.then(() => {
      if (this.problem) throw new Error(this.problem);
      this.asking = true;
      return work().finally(async () => {
        await this.quiet();
        this.asking = false;
      });
    }).catch((error) => {
      if (/did not answer in time/.test(error.message)) this.close();
      // The error can say more than the problem, such as what may still be on.
      throw this.problem && !error.message.startsWith(this.problem) ? new Error(this.problem) : error;
    });
    this.turn = result.catch(() => {});
    return result;
  }

  // Whether the app on the chip is that of an ELF file, or null if nobody can say yet. ESP-IDF
  // keeps the start of the file's SHA-256 in RAM, which is exact. Without it the code in RAM is
  // compared, and the answer is 'code' if it is the same, since the code in flash can still
  // differ. Flash is not read. An app crashes if somebody reads a part of flash that it does
  // not use, which is likely with the ELF file of another app. In ROM no app is loaded yet.
  compare({ code, hash }) {
    return this.ask(async () => {
      const { running, pc } = await this.look();
      if (!running && EspMap.at(this.target, pc ?? 0) === 'ROM') return null;
      const read = async (from, width, count) => {
        const answer = await this.within(this.send(`read_memory ${hex(from)} ${width} ${count}`));
        const values = answer.slice(2).trim().split(/\s+/).map(Number);
        return answer.startsWith('0') && values.length === count && !values.some(Number.isNaN) ? values : null;
      };
      if (hash) {
        const text = String.fromCharCode(...await read(hash.address, 8, hash.size - 1) ?? []);
        if (/^[0-9a-f]{8,}$/.test(text)) return hash.text.startsWith(text);
      }
      if (!code) return null;
      const { address, bytes } = code;
      const step = 1024;
      for (let at = 0; at < bytes.length; at += step) {
        // The last word can go past the end of the code, but never past the end of the RAM.
        const words = await read(address + at, 32, Math.ceil(Math.min(step, bytes.length - at) / 4));
        if (!words) return null;
        const halves = this.original(address + at, words.flatMap((word) => [word & 0xffff, word >>> 16]));
        const differs = (half, index) => {
          const place = at + index * 2;
          return place + 1 < bytes.length ? half !== bytes.readUInt16LE(place) : place < bytes.length && (half & 0xff) !== bytes[place];
        };
        if (halves.some(differs)) return false;
      }
      return 'code';
    });
  }

  // The RAM of a chip that stands still in a crash, with the place where the panic handler of
  // ESP-IDF saved the registers. It is null if the app has not crashed.
  crash(symbols) {
    return this.ask(async () => {
      const { running, pc, core } = await this.look();
      const [saved, handler] = ['g_exc_frames', '_panic_handler'].map((name) => symbols.find((one) => one.name === name));
      // ESP-IDF has one pointer for each core. An ELF file can claim anything, and must not make this read a lot.
      if (running || pc === null || !saved || ![4, 8].includes(saved.size) || saved.address % 4 !== 0) return null;
      if (pc === handler?.address) return this.caught(core ?? 0, saved.address);
      const read = async (address, count) => {
        const text = EspMap.at(this.target, address, count * 4) === 'RAM' ? await this.within(this.send(`read_memory ${hex(address)} 32 ${count}`)) : '1';
        return text.startsWith('0') ? text.slice(2).trim().split(/\s+/).map(Number) : [];
      };
      const crashes = [];
      for (const [core, frame] of (await read(saved.address, saved.size / 4)).entries()) {
        const [place] = frame ? await read(frame, 1) : [];
        if (place !== undefined) crashes.push({ core, frame, place });
      }
      // Right after a reset the RAM still has the crash before it, while the chip runs in ROM.
      const here = crashes.filter((one) => one.place === pc);
      const crash = here.find((one) => one.core === core) ?? here[0] ?? (EspMap.at(this.target, pc) === 'ROM' ? null : crashes[0]);
      if (!crash) return null;
      return { core: crash.core, frame: crash.frame, ...await this.dump(saved.address), ...await this.around() };
    });
  }

  // The same for a chip that stands before the first instruction of the panic handler, which has saved nothing
  // yet. The registers are still those of the crash, and only the pc is in a register of its own.
  async caught(core, address) {
    const text = await this.within(this.send('[target current] get_reg {mepc mcause mtval}'));
    const [pc, cause, value] = (text.match(/0x[0-9a-f]+/gi) ?? []).map(Number);
    if (value === undefined) return null;
    const { live, fuses } = await this.around();
    live[core]?.writeUInt32LE(pc, 0);
    return { core, cause, value, ...await this.dump(address), live, fuses };
  }

  // A task that uses the FPU for the first time comes to the panic handler too, and then goes on. With a
  // right stack pointer the handler can deal with an illegal instruction, so this is not yet the awaited crash.
  // The answer says whether the app went on.
  letPass(address) {
    return this.ask(async () => {
      let passed = false;
      this.sampling = true;
      try {
        for (const end = Date.now() + 1000; Date.now() < end; await delay(5)) {
          const { running, pc } = await this.look();
          if (running) continue;
          const text = await this.within(this.send('set out {}; foreach one [target names] { append out "[$one get_reg {pc sp mcause}];" }; set out'));
          const cores = text.split(';').slice(0, -1).map((one) => (one.match(/0x[0-9a-f]+/gi) ?? []).map(Number));
          // A core whose registers could not be read counts too.
          const crashed = cores.findIndex(([at, sp, cause]) => at === undefined || (at === address && ((cause & 0xfff) !== 2 || !/RAM/.test(EspMap.at(this.target, sp)))));
          if (crashed >= 0) {
            await this.within(this.send(`targets [lindex [target names] ${crashed}]`));
            await this.look();
          }
          if (pc !== address || crashed >= 0 || cores.length === 0 || !(await this.within(this.send('resume'))).startsWith('0')) return passed;
          passed = this.ran = true;
        }
        // The next stop is looked at in the next call.
        this.state = { ...this.state, running: true, name: 'running', pc: null };
        this.changed = true;
        return passed;
      } finally {
        this.sampling = false;
        this.collect();
      }
    });
  }

  // The RAM of a halted chip around an address, for a look at what the app keeps there, with the stack
  // pointer of each core and whether the chip stands in ROM.
  memory(address) {
    return this.ask(async () => {
      const { name, pc, core } = await this.look();
      const cores = await this.within(this.send('set out {}; foreach one [target names] { append out "[$one curstate] " }; set out'));
      if (name !== 'halted' || /running/.test(cores)) throw new Error('Halt the target first. While the app runs, its memory changes during the read.');
      const { live, fuses } = await this.around();
      return { ...await this.dump(address), fuses, live, core: core ?? 0, rom: EspMap.at(this.target, pc ?? 0) === 'ROM', sps: live.map((one) => one?.readUInt32LE(8) ?? null) };
    });
  }

  // All the RAM around an address. Only a chip that is halted gives one that fits together.
  async dump(address) {
    if (EspMap.at(this.target, address) !== 'RAM') throw new Error('The ELF file names a place that is not in the RAM of this chip.');
    const [low, high] = EspMap.range(this.target, address);
    const file = path.join(this.folder, 'ram');
    const { level } = this;
    try {
      // The detailed log of so many bytes would take far longer than the bytes.
      if (level > 2) await this.within(this.send('debug_level 2'));
      const { failed } = await this.record(`dump_image {${file}} ${hex(low)} ${high - low}`);
      if (failed) throw new Error('OpenOCD could not read the RAM of the chip.');
      return { chip: this.target, address: low, ram: fs.readFileSync(file) };
    } finally {
      fs.rmSync(file, { force: true });
      if (level > 2) await this.within(this.send(`debug_level ${level}`));
    }
  }

  // What a core dump has besides the RAM, which is the registers of every core and the efuses with
  // the revision of the chip. The core that the page shows stays the same.
  async around() {
    const cores = await this.within(this.send(`set out {}; foreach one [target names] { if {[catch {$one get_reg {${frameOrder}}} text]} { set text {} }; append out "core $text\n" }; set out`));
    const [address, count] = fuses[this.target] ?? [0, 0];
    const text = count ? await this.within(this.send(`read_memory ${hex(address)} 32 ${count}`)) : '';
    return {
      live: cores.split(/^(?:0 )?core /m).slice(1).map((one) => {
        const values = one.match(/0x[0-9a-f]+/gi) ?? [];
        return values.length === 32 ? Buffer.from(Uint32Array.from(values, Number).buffer) : null;
      }),
      fuses: { address, words: text.startsWith('0 ') ? text.slice(2).trim().split(/\s+/).map(Number) : [] },
    };
  }

  // The state of the chip. OpenOCD says when it changed, so it is only asked then.
  current() {
    return this.ask(async () => (this.changed || !this.notified ? this.look() : this.state));
  }

  operate(request) {
    const command = checkCommand(request.command, this.known);
    return this.ask(() => this.perform(command));
  }

  // Runs one command inside a turn, with everything that the page shows afterwards.
  async perform(command) {
    const { list, watched } = this.points;
    const before = new Set([...list, ...this.watches].map((one) => one.address));
    // An app that is to run gets its breakpoints before its first instruction.
    const runs = /^reset(\s+run)?\s*$/.test(command);
    this.fell = false;
    const anew = /^reset(\s+(run|halt|init))?\s*$/.test(command) && list.length + watched > 0 ? this.anew() : null;
    const recorded = await this.verify(await this.record(command, true, anew ? `${runs ? 'reset halt' : command}; ${anew.off}; ${anew.on}; ${runs ? 'if {!$lab_bad} {resume}' : 'set lab_end {}'}` : command));
    // Other commands can reset the chip on their way, such as program_esp.
    const said = !anew && this.fell ? await this.recover() : anew && !recorded.failed ? await this.done(anew) : [];
    if (said.includes(damaged)) recorded.failed = true; // Nothing may resume the target after that.
    recorded.output.push(...said.map((text) => ({ level: 'Info', text })));
    const [, level] = /^debug_level (\d)$/.exec(command) ?? [];
    if (level && !recorded.failed) this.level = Number(level);
    const chosen = /^targets \S/.test(command);
    if (chosen && !recorded.failed) this.ran = false;
    // Another core has registers of its own.
    const registers = chosen ? { registers: await this.listRegisters() } : {};
    const state = await this.look();
    const points = await this.lookForPoints();
    // ESP-IDF can have set one of its own since the last look.
    const [, own] = /^[bw]p\s+(\w+)/.exec(command) ?? [];
    if (own && !recorded.failed && !before.has(Number(own))) this.yours.add(Number(own));
    return { ...recorded, ...registers, state, points, debugLevel: this.level, tracing: this.trace !== null, log: this.takeLog() };
  }

  nextTrace() {
    return path.join(this.folder, `trace-${++this.traces}.esptrace`);
  }

  // The folder of the session has a long name that says nothing to the reader.
  brief({ command, output, ...rest }) {
    const short = (text) => text.replaceAll(`${this.folder}${path.sep}`, '');
    return { ...rest, command: short(command), output: output.map((one) => ({ ...one, text: short(one.text) })) };
  }

  // Whether the RAM still has the trace of a crash, which the next trace would replace.
  async hasCrash() {
    return /capture reason panic/.test((await this.record('esp riscv_trace info')).answer);
  }

  // Starts a hardware trace of the app. A trace of a crash that is still in the RAM would be lost,
  // so it has to be wanted twice.
  startTrace(sure) {
    return this.ask(async () => {
      if (this.trace) throw new Error('A trace is running already. Stop it first.');
      if (!sure && await this.hasCrash()) return { crashed: true };
      const file = this.nextTrace();
      const done = this.brief(await this.perform(`esp riscv_trace start loop ${file}`));
      if (!done.failed) this.trace = file;
      return { ...done, tracing: !done.failed, problem: done.failed ? locked(done.answer) : null };
    });
  }

  // Lets OpenOCD write the trace into its file, whose name is part of the answer. An app that
  // starts its trace itself is only read, and goes on with it.
  stopTrace() {
    return this.ask(async () => {
      const own = this.trace;
      const file = own ?? this.nextTrace();
      const done = this.brief(await this.perform(own ? 'esp riscv_trace stop' : `esp riscv_trace dump ${file}`));
      if (own) await this.settle(done.failed);
      return { ...done, tracing: this.trace !== null, file: done.failed ? null : file };
    });
  }

  // Reads what the page shows about the halted chip. Its traffic is part of no command, so it
  // is taken out of the log and not shown.
  inspect(names) {
    return this.ask(async () => {
      if ((await this.look()).running) return { state: this.state, registers: [] };
      // A debugger that was killed leaves its breakpoints in the chip, where nobody sees them. OpenOCD
      // clears those when it counts the triggers, and keeps the ones of the app.
      if (!this.counted) this.counted = !(await this.record('foreach one [target names] { $one riscv reserve_trigger }')).failed;
      // A pc that was set by hand can point at a peripheral, which must not be read unasked.
      const { refuse, ask } = EspMap.check(this.target, 'hw', this.state.pc ?? 0, 4);
      const fetchable = this.state.pc !== null && !refuse && !ask;
      const { answer, time } = await this.record(`set out {}; foreach one {${names.join(' ')}} { if {[catch {reg $one} text]} { append out "$one ?\\n" } else { append out $text "\\n" } }; `
        + `${fetchable ? `if {[catch {read_memory ${hex(this.state.pc)} 16 2} text]} { append out "code ?" } else { append out "code $text" }; ` : ''}set out`);
      const registers = [...answer.matchAll(/^(\S+) (?:\(\/\d+\): (0x\w+)|\?)/gm)].map(([, name, value]) => ({ name, value: value ? parseInt(value, 16) : null }));
      const code = /^code (0x\w+) (0x\w+)/m.exec(answer);
      const points = await this.lookForPoints();
      return { state: this.state, points, time, registers, code: code ? this.original(this.state.pc, [parseInt(code[1], 16), parseInt(code[2], 16)]) : null };
    });
  }

  // The halves of the instruction at this address as the program has them, without the ebreaks
  // of software breakpoints.
  original(address, halves) {
    return halves.map((half, index) => {
      const at = address + index * 2;
      const point = this.points.list.find((one) => !one.hard && at >= one.address && at < one.address + one.size);
      return point ? (at === point.address ? point.old & 0xffff : point.old >>> 16) : half;
    });
  }

  // How long the instruction at this address is. Its lowest two bits say that.
  measure(address) {
    return this.ask(async () => {
      if ((await this.look()).running) throw new Error('Halt the target first.');
      const { failed, answer } = await this.record(`read_memory ${hex(address)} 16 1`);
      if (failed) throw new Error(`OpenOCD could not read the memory at ${hex(address)}.`);
      return (this.original(address, [parseInt(answer, 16)])[0] & 3) === 3 ? 4 : 2;
    });
  }

  // Removes all breakpoints and watchpoints, and says whether none is left.
  async clean() {
    try {
      await this.within(this.send('catch halt; catch {rbp all}; catch {rwp all}'), 20000);
      const { list, watched } = await this.lookForPoints();
      return list.length + watched === 0;
    } catch {
      return false;
    }
  }

  // OpenOCD can still have the trace after a stop that failed.
  async settle(failed) {
    if (!failed || !/OpenOCD capture/.test((await this.record('esp riscv_trace info')).answer)) this.trace = null;
  }

  // Records a short piece of a running app, for a profile. It begins and lasts at random, so that
  // work which comes again and again is not always met at the same place. The file is null if the
  // chip did not run on until the end, and `problem` has the words of a stop that failed. The trace
  // of a crash is not replaced unless the reader is `sure`.
  // Another way to `finish` it can do more than wait and stop the trace.
  sample(sure, finish = () => delay(20 + Math.random() * 60).then(() => this.record('esp riscv_trace stop'))) {
    return this.ask(async () => {
      if (this.trace) throw new Error('A trace is running already. Stop it first.');
      if (!(await this.look()).running) return { file: null, state: this.state };
      const file = this.nextTrace();
      this.sampling = true;
      try {
        if (!sure && await this.hasCrash()) return { file: null, state: this.state, crashed: true };
        const started = await this.record(`esp riscv_trace start loop ${file}`);
        // OpenOCD names only what it did not find in the app.
        if (started.failed && /Debug stubs table not found|does not support/i.test(started.answer)) throw new Error('This app has no trace component. Build it with CONFIG_ESP_RISCV_TRACE_ENABLE and CONFIG_ESP_RISCV_TRACE_OPENOCD, or reset the chip if it was just flashed.');
        if (started.failed) throw new Error(locked(started.answer) || started.answer || 'OpenOCD could not start the trace.');
        this.trace = file;
        // The trace has to end also if this fails.
        const { failed, answer, trouble } = await finish().catch(async (error) => {
          if (this.problem) throw error;
          return { ...await this.record('esp riscv_trace stop'), trouble: error };
        });
        await this.settle(failed);
        if (trouble) throw trouble;
        return { file: failed ? null : file, state: await this.look(), ...(failed && { problem: answer || 'OpenOCD could not stop the trace.' }) };
      } finally {
        this.sampling = false;
      }
    });
  }

  // Ends a trace that nobody wants any more.
  async dropTrace() {
    try {
      const answer = await this.within(this.send('esp riscv_trace stop'), 5000);
      return answer.startsWith('0') || /Nothing to stop/.test(answer);
    } catch {
      return false;
    }
  }

  // A chip that was halted goes on, and OpenOCD ends by itself. If it does not, the end of
  // its input ends it. Breakpoints are taken back first, which needs a halted
  // chip. If one stays, the chip is left halted, since the program would run into it with no
  // debugger there. The answer says so, and is null if all is well.
  async end() {
    if (this.ended) return this.ended;
    this.variables?.stop();
    this.ended = (async () => {
      const left = [];
      let shared = null;
      // This is said at the end, since it is no reason to leave the chip halted.
      const { cache } = this;
      if (!this.problem && (cache?.on || cache?.own)) {
        await cache.stop();
        if (cache.left) shared = CacheMonitor.shared;
      }
      if (this.socket && !this.problem) {
        await this.turn;
        const { list, watched } = this.points;
        if (this.trace && !await this.dropTrace()) left.push('OpenOCD could not stop the hardware trace. Reset the chip before you use it.');
        if (list.length + watched > 0 && !await this.clean()) left.push('OpenOCD could not remove every breakpoint, so the target was left halted. Reset it before you use it.');
        if (left.length === 0) {
          await Promise.race([this.send('catch {if {[[target current] curstate] eq "halted"} resume}'), delay(3000)]);
        }
        this.socket.write('shutdown\x1a');
        const [openocd] = this.processes;
        for (let turns = 40; turns > 0 && openocd.exitCode === null; --turns) await delay(50);
      }
      if (cache?.own) left.push(CacheMonitor.unsure);
      if (shared) left.push(shared);
      this.close();
      return left.join(' ') || null;
    })();
    return this.ended;
  }

  close() {
    this.variables?.stop();
    super.close();
    this.reader?.destroy();
    fs.rmSync(this.folder, { recursive: true, force: true });
  }
}

module.exports = { Esp, checkCommand, find, installed, readHelp };
