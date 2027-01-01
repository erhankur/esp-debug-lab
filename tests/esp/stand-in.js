#!/usr/bin/env node
// Stands for Espressif's OpenOCD and its detection script in the tests. It answers over a
// Tcl port and writes the transfers that were recorded on an ESP32-C5 into the adapter's log,
// with the times they had. It knows nothing about JTAG.
'use strict';
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { batch, clearError, readMemory, readRegister, search } = require('./adapter.js');

const FakeCache = require('./cache.js');
const FakeVariables = require('./variables.js');

const options = process.argv.slice(2);
const cache = new FakeCache('esp32c5');
const variables = new FakeVariables(process.env.STAND_IN_WORDS);
if (options.includes('-b')) {
  const board = (name, target, files, more) => ({ name, target: process.env.STAND_IN_TARGET ?? target, interface: 'esp_usb_jtag', config_files: files, location: 'usb://0-1', serial_number: 'not for the page', ...more });
  console.log(JSON.stringify({ boards: process.env.STAND_IN_EMPTY ? [] : [
    board('ESP32-C5 chip (via builtin USB-JTAG)', 'esp32c5', ['board/esp32c5-builtin.cfg']),
    board('ESP32-C5 chip with its LP core', 'esp32c5', ['board/esp32c5-lpcore-builtin.cfg']),
    board('A chip with a strange file', 'esp32c5', ['board/../../secret.cfg']),
    board('A board with another adapter', 'esp32c5', ['board/esp32c5-builtin.cfg'], { interface: 'ftdi' }),
    board('ESP32-S3 chip (via builtin USB-JTAG)', 'esp32s3', ['board/esp32s3-builtin.cfg']),
    board('ESP32-C2 chip (via ESP USB Bridge)', 'esp32c2', ['board/esp32c2-bridge.cfg'], { interface: 'esp_usb_bridge', location: 'usb://0-2' }),
  ] }));
  process.exit(0);
}

const names = ['000', '001', '010', '011', '100', '101', '110', '111', 'srst0', 'srst1', 'flush', 'rsv', 'rep0', 'rep1', 'rep2', 'rep3'];
const recordings = Object.fromEntries(['timing', 'details'].map((kind) => [kind, JSON.parse(fs.readFileSync(path.join(__dirname, `c5-${kind}.json`), 'utf8'))]));
const port = Number(/tcl port (\d+)/.exec(options.join(' '))[1]);
const watchdogs = ['60008064', '60008048', '6000807C', '60009064', '60009048', '6000907C', '600b1c18', '600B1C00', '600b1c20', '600b1c1c', '600b1c30'];
let log = null;
let kind = 'timing';
let state = 'running';
let pc = '0x40800dbe';
let turns = {};
let last = '';
// The breakpoints. Only memory below flash takes the ebreak of a software one.
let counts = '';
let points = [];
let core = 0; // The one that is shown, if there is more than one.
let tracing = null; // The file of the hardware trace.
let searches = 0; // How often the counters were read in the middle of a trace.
const flash = 0x42000000;
const memory = new Map();
const registers = new Map();

function transfer(one) {
  const bytes = one.bytes.match(/../g)?.join(' ') ?? '';
  if (one.way === 'in') return `Read ${one.done} of ${one.size} bytes (${Math.ceil(one.bits / 8)} (${one.bits} bits) were pending): \n:r ${one.done.toString(16)}\n${bytes}\n`;
  return `Wrote ${one.done} of ${one.size} bytes:\n:w ${one.size.toString(16)} ${bytes}\n${[...one.bytes].map((digit) => names[parseInt(digit, 16)]).join(' ')}\n`;
}

// Writes what was recorded between the beginning and the end of a command.
let first = '0';
function replay(command) {
  const { commands, entries, log: lines } = recordings[kind];
  const all = commands.filter((one) => one.command === command);
  if (all.length === 0) return false;
  turns[command] = (turns[command] ?? -1) + 1;
  const { begin, end } = all[turns[command] % all.length];
  const inside = (one) => one.t >= begin && one.t <= end;
  const parts = [...lines.filter(inside).filter((one) => !/^0 /.test(one.text)).map((one) => ({ t: one.t, text: one.text })), ...entries.filter(inside)].sort((one, other) => one.t - other.t);
  const start = process.hrtime.bigint();
  for (const one of parts) {
    while (Number((process.hrtime.bigint() - start) / 1000n) < one.t - begin);
    if (one.text) fs.writeSync(2, `${one.text}\n`);
    else fs.writeSync(log, transfer(one));
  }
  return true;
}

function answer(text) {
  if (text.includes('tcl notifications on')) {
    fs.writeSync(2, 'Info : Target Notification output  is enabled\n');
    return '0 ';
  }
  if (text.includes('riscv reserve_trigger')) {
    fs.writeSync(2, 'Info : [esp32c5] Found 2 triggers\n');
    return '0 ';
  }
  if (text.includes('jtag names')) return `0 1 2 ${watchdogs.map((one) => `mww 0x${one} 0`).join('; ')}`;
  if (process.env.STAND_IN_CORE && text.includes('$one debug_reason')) core = state === 'halted' ? process.env.STAND_IN_CORE : core;
  if (text.includes('curstate]; if')) return `0 ${state}${state === 'halted' ? ` ${pc}` : ''}${process.env.STAND_IN_CORE ? ` core ${core}` : ''}`;
  if (process.env.STAND_IN_END && /^set lab_failed.*(rbp all\}|resume\})/.test(text)) fs.appendFileSync(process.env.STAND_IN_END, `${text}\n`);
  if (text.includes('catch {rbp all}') && !process.env.STAND_IN_STUCK) points = [];
  if (text.includes('foreach one {pc')) {
    const half = points.some((one) => !one.hard && one.at === pc) ? '0x9002' : '0xa001';
    return `0 ${/foreach one \{(.*?)\}/.exec(text)[1].split(' ').map((name, index) => `${name} (/32): ${name === 'pc' ? pc : registers.get(name) ?? `0x${(index * 0x1111).toString(16).padStart(8, '0')}`}\n`).join('\n')}code ${half} 0x1141`;
  }
  if (text.includes('get_reg {mepc')) {
    first = '0x0'; // From here on the first core has registers too.
    return '0 mepc 0x40800dbc mcause 0x30000005 mtval 0x72657465';
  }
  if (text.includes('get_reg {pc sp mcause}')) return `0 pc ${pc} sp 0x72657465 mcause 0x30000005`;
  if (text.includes('get_reg {pc')) return `0 ${[first, process.env.STAND_IN_LIVE ?? ''].map((pc) => `core ${pc && Array.from({ length: 32 }, (_, index) => `x${index} ${index ? '0x40803180' : pc}`).join('\n')}`).join('\n')}`;
  // The two scripts of the search for hotspots. In every other sample the cache misses much.
  if (text.includes('debug_reason')) {
    const from = [100, 0, 0, 0, 0, 100, 0, 0, 0, 0];
    const counted = (accesses, reads, fills) => `0 [esp32c5] Target halted, PC=0x40800DBE, debug_reason=00000000\n\n${[...from, 100 + accesses, 0, 0, 0, 0, 100 + reads, 0, 0, fills, 0].join(' ')}`;
    if (!text.includes('wait_halt')) {
      if (process.env.STAND_IN_CRASHES) state = 'halted';
      if (state === 'halted') return '0 stopped';
      const busy = ++searches % 2 === 0;
      fs.writeFileSync(tracing, busy ? 'stop busy' : 'stop');
      tracing = null;
      return counted(200000, busy ? 3000 : 900, busy ? 2000 : 10);
    }
    if (process.env.STAND_IN_QUIET) {
      fs.writeSync(2, 'Error: [esp32c5] timed out while waiting for target halted\nError: something else\n');
      return '0 quiet';
    }
    return counted(9000, 2600, 2500 + (++searches % 3));
  }
  variables.state = state;
  const watched = variables.answer(text);
  if (watched) return watched;
  cache.state = state;
  const counted = cache.answer(text);
  if (counted) return counted;
  const command = /capture \{(.*?)\}\}/.exec(text)?.[1] ?? '';
  if (command.startsWith('debug_level')) {
    kind = command.endsWith('4') ? 'details' : 'timing';
    return '0 ';
  }
  // A reset with breakpoints is a script, which takes them all out and sets some again.
  if (/set lab_set 0/.test(text)) {
    const kept = points.filter((one) => !text.includes(`rbp ${one.at}`));
    const set = [...text.matchAll(/catch \{bp (\w+) (\d) hw\}/g)].map(([, at, size]) => ({ at, size, hard: true }));
    counts = `${set.length} ${points.filter((one) => !one.hard && !kept.includes(one)).length} ${process.env.STAND_IN_STUCK ? 1 : 0}`;
    points = [...kept, ...set];
    state = /\{!\$lab_bad\} \{resume|\{1 && !\$lab_bad/.test(text) ? 'running' : 'halted';
    return '0 ';
  }
  if (/list \$lab_set/.test(text)) return `0 ${counts}`;
  if (command === 'reg a1 force') {
    log = fs.openSync('/dev/null', 'w');
    state = 'running';
    fs.writeSync(2, 'Error: libusb_bulk_write error: LIBUSB_ERROR_IO\nInfo : esp_usb_jtag: Device found. Base speed 24000KHz, div range 1 to 255\nInfo : [esp32c5] Hart unexpectedly reset!\n');
    return '0 ';
  }
  const again = /^.*espusbjtag log \{(.*?)\}/.exec(text);
  if (again) {
    log = fs.openSync(again[1], 'w');
    return '0 ';
  }
  if (command === 'reg a0 force') {
    fs.writeSync(2, 'Error: esp_usb_jtag: failed to revive USB device!\n');
    return '1 ';
  }
  if (command === 'echo trouble') {
    fs.writeSync(2, 'Warn : <b>nearly</b>\nError: trouble\n');
    return '0 ';
  }
  if (command === 'reg nothing') return '1 register nothing not found in current target';
  if (command === 'help') return `0 ${fs.readFileSync(path.join(__dirname, 'help.txt'), 'utf8')}`;
  if (command.startsWith('flash erase_address')) return '0 erased';
  if (command === 'flash probe 0') {
    fs.writeSync(2, 'Error: Target not halted\nError: auto_probe failed\n');
    return '1 ';
  }
  if (/^targets \d$/.test(command)) {
    core = command.at(-1);
    return '0 ';
  }
  if (command === 'targets') return '0 0* esp32c5 esp32c5 little esp32c5.tap1 halted';
  const [, trace, file] = /^esp riscv_trace (info|start loop|stop|dump) ?(.*)$/.exec(command) ?? [];
  if (trace === 'info') return `0 trace snapshot${process.env.STAND_IN_PANIC ? ', capture reason panic' : ''}${tracing ? '\nOpenOCD capture: loop' : ''}`;
  if (trace && process.env.STAND_IN_AUTOSTART && trace !== 'dump') return '1 RISC-V trace start/stop is disabled in firmware (ESP_RISCV_TRACE_AUTOSTART).';
  if (trace === 'start loop' && process.env.STAND_IN_LOCKED) return '1 Failed to write memory (addr=0x40802750) progbuf=failed (progbuf startup failed)\nFailed to write stub jumper!';
  if (trace === 'start loop' && process.env.STAND_IN_UNTRACED) return '1 Debug stubs table not found. Reset the target with OpenOCD connected.';
  if (trace === 'start loop') tracing = file;
  if (trace === 'stop' && process.env.STAND_IN_UNSTOPPED) return '1 RISC-V trace stop failed';
  if (trace === 'stop' || trace === 'dump') {
    fs.writeFileSync(file || tracing, trace);
    if (process.env.STAND_IN_END) fs.appendFileSync(process.env.STAND_IN_END, 'trace\n');
    tracing = null;
  }
  if (trace) return `0 RISC-V trace ${trace} is done`;
  const [name, at, size, hard] = command.split(' ');
  if (command === 'bp') return `0 ${points.map((one) => (one.hard ? `Hardware breakpoint(IVA): addr=${one.at}, len=0x${one.size}, num=0` : `Software breakpoint(IVA): addr=${one.at}, len=0x${one.size}, orig_instr=0xa001`)).join('\n')}`;
  if (command === 'wp') return '0 ';
  if (name === 'bp') {
    if (points.some((one) => one.at === at)) return `1 Duplicate Breakpoint address: ${at}`;
    if (points.length === 0) fs.writeSync(2, 'Info : [esp32c5] Found 2 triggers\n');
    points.push({ at, size, hard: hard === 'hw' });
    return `0 breakpoint set at ${at}`;
  }
  if (command === 'mdw 0x0') {
    // The first register is one that the chip does not have.
    for (const one of batch([...readRegister(0xc22, 3), ...readMemory(0, 3), ...clearError])) fs.writeSync(log, transfer(one));
    fs.writeSync(2, 'Error: [esp32c5] Failed to read memory (addr=0x0)\n');
    return '1 ';
  }
  if (command === 'mdw 0x4') for (const one of batch([...readRegister(0xc22, 3), ...readMemory(4)])) fs.writeSync(log, transfer(one));
  if (name === 'mdw') {
    const values = Array.from({ length: Number(size) }, (_, index) => (memory.get(Number(at) + index * 4) ?? index).toString(16).padStart(8, '0'));
    return `0 ${Array.from({ length: Math.ceil(values.length / 8) }, (_, row) => `0x${(Number(at) + row * 32).toString(16)}: ${values.slice(row * 8, row * 8 + 8).join(' ')} `).join('\n')}`;
  }
  if (name === 'write_memory') {
    for (const [index, value] of /\{(.*?)$/.exec(command)[1].split(' ').entries()) memory.set(Number(at) + index * 4, Number(value));
    return '0 ';
  }
  if (name === 'mww') {
    memory.set(Number(at), Number(size));
    return '0 ';
  }
  // One that OpenOCD knows a value for, one that it does not, and one that it will write later.
  if (command === 'reg') return '0 ===== RISC-V Registers\n(1) ra (/32): 0x42010a8c\n(11) a1 (/32)\n(833) mstatus (/32): 0x00000089 (dirty)';
  if (name === 'reg' && size?.startsWith('0x')) {
    registers.set(at, size);
    return `0 ${at} (/32): ${size}`;
  }
  if (name === 'rbp') {
    if (process.env.STAND_IN_STUCK) return `1 Error during removal of breakpoint at address ${at}`;
    points = points.filter((one) => at !== 'all' && one.at !== at);
    return '0 ';
  }
  // The RAM of a crashed chip, if a test gives one.
  const crash = process.env.STAND_IN_CRASH;
  if (name === 'dump_image') {
    fs.copyFileSync(crash, at.slice(1, -1));
    return '0 dumped';
  }
  if (name === 'read_memory' && size === '32' && crash && Number(at) < 0x40860000) {
    const ram = fs.readFileSync(crash);
    return `0 ${Array.from({ length: Number(hard) }, (_, index) => ram.readUInt32LE(Number(at) - 0x40800000 + index * 4)).join(' ')}`;
  }
  if (name === 'read_memory') {
    // A long ebreak ends with the same half as ecall, which stands at one place in flash.
    const half = (place) => {
      const set = points.find((one) => !one.hard && place >= Number(one.at) && place < Number(one.at) + Number(one.size) && place < flash);
      if (set) return set.size === '2' ? 0x9002 : place === Number(set.at) ? 0x0073 : 0x0010;
      return place === 0x42000100 ? 0x0073 : place === 0x42000102 ? 0 : 0xa001;
    };
    const each = Number(size) / 8;
    // The hash that an app keeps, given as its address and text.
    const [hashAt, hash] = (process.env.STAND_IN_HASH ?? '').split(' ');
    if (each === 1 && hash && Number(at) === Number(hashAt)) return `0 ${[...hash].map((one) => `0x${one.charCodeAt(0).toString(16)}`).join(' ')}`;
    return `0 ${Array.from({ length: Number(hard) }, (_, index) => {
      const place = Number(at) + index * each;
      return `0x${((each === 4 ? half(place + 2) * 65536 : 0) + half(place)).toString(16)}`;
    }).join(' ')}`;
  }
  if (/^reset/.test(command) && tracing) {
    fs.writeSync(2, `Warn : Target reset. RISC-V trace capture to ${tracing} was dropped.\n`);
    tracing = null;
  }
  if (/^reset/.test(command)) cache.reset();
  if (!replay(command)) return `1 ${command} was not recorded`;
  state = /^(resume|reset run)$/.test(command) ? 'running' : 'halted';
  if (command === 'reset halt') pc = '0x40001814';
  if (command === 'halt') pc = '0x40800dbe';
  return '0 ';
}

fs.writeSync(2, 'Open On-Chip Debugger stand-in\nInfo : esp_usb_jtag: serial (AA:BB:CC:DD:EE:FF)\nInfo : esp_usb_jtag: Device found. Base speed 24000KHz, div range 1 to 255\nInfo : clock speed 24000 kHz\n');
if (process.env.STAND_IN_BROKEN) {
  fs.writeSync(2, 'Error: JTAG scan chain interrogation failed: all zeroes\nError: Check JTAG interface, timings, target power, etc.\n');
  process.exit(1);
}
// OpenOCD runs this procedure before it looks for the chip.
log = fs.openSync(/proc jtag_init \{\} \{ espusbjtag log \{(.*?)\}; lab_jtag_init \}/.exec(options.join(' '))[1], 'w');
const examine = [[1, 0, 0x10], [2, 1, 0x10], [1, 0, 0x11], [1, 0, 0x12], [0, 0, 0]].map(([op, data, address]) => ({ op, data, address }));
for (const one of [...search(), ...batch(examine)]) fs.writeSync(log, transfer(one));
net.createServer((socket) => {
  let rest = '';
  socket.on('error', () => {});
  socket.setEncoding('utf8').on('data', (part) => {
    const all = (rest + part).split('\x1a');
    rest = all.pop();
    for (const text of all) {
      if (text === 'shutdown') process.exit(0);
      // The result of a line goes to the port and to OpenOCD's own log.
      const own = text === 'return "$lab_failed $lab_text"' ? last : answer(text);
      const later = text.endsWith('set lab_done {}');
      if (later) last = own;
      else if (own) fs.writeSync(2, `${own}\n`);
      socket.write(`${later ? '' : own}\x1a`);
      if (text.includes('capture {resume}') && process.env.STAND_IN_HALTS) {
        setTimeout(() => {
          state = 'halted';
          if (process.env.STAND_IN_HALTS === 'point') pc = points[0].at;
          if (process.env.STAND_IN_HALTS === 'crash') points = [{ at: pc, size: '4', hard: true }]; // ESP-IDF does this where the app crashed.
          socket.write('type target_event event halted\r\n\x1atype target_state state halted\r\n\x1a');
        }, 100);
      }
    }
  });
}).listen(port, '127.0.0.1');
