// Writes a log as Espressif's adapter driver does for a long batch of scans. The sizes and the
// order of sending and reading follow esp_usb_jtag.c, which reads answers before the batch ends.
'use strict';
const outSize = 2048;
const packet = 64;
const inSize = 64;
const room = (inSize + 4 - 1) * 8;

// `scans` are accesses to the debug module, each with the 34 lower bits as [op, data] and its
// address. The hart answers each with the data of the access before it.
function batch(scans, { lead = 1, width = 45 } = {}) {
  const entries = [];
  let nibbles = [];
  let pending = 0;
  let previous = null;
  let count = 0;
  const answers = [];
  const push = (way, bytes, more) => entries.push({ t: entries.length, way, done: bytes.length / 2, size: bytes.length / 2, ...more, bytes });
  const receive = () => {
    const bits = pending;
    const size = Math.min(inSize, Math.ceil(bits / 8));
    const part = answers.splice(0, Math.min(bits, size * 8));
    let bytes = '';
    for (let at = 0; at < size; ++at) bytes += Array.from({ length: 8 }, (_, bit) => (part[at * 8 + bit] ?? 0) << bit).reduce((sum, one) => sum | one, 0).toString(16).padStart(2, '0');
    push('in', bytes, { bits });
    pending -= Math.min(bits, size * 8);
  };
  const send = () => {
    push('out', nibbles.map((one) => one.toString(16)).join(''));
    nibbles = [];
    while (pending > room) receive();
  };
  const raw = (code) => {
    nibbles.push(code);
    if (nibbles.length === outSize * 2) send();
    if (nibbles.length > 0 && nibbles.length % (packet * 2) === 0 && pending > room) send();
  };
  const write = () => {
    if (count === 0) return;
    raw(previous);
    for (let left = count - 1; left > 0; left >>= 2) raw(12 + (left & 3));
    count = 0;
  };
  const clock = (tdi, tms, capture, answer) => {
    const code = capture << 2 | tms << 1 | tdi;
    if (code !== previous || count === 1024) write();
    previous = code;
    ++count;
    if (capture) {
      ++pending;
      answers.push(answer);
    }
  };
  let before = 0n;
  for (const { op, data, address } of scans) {
    const sent = BigInt(op) | BigInt(data) << 2n | BigInt(address) << 34n;
    for (const tms of [1, 0, 0]) clock(0, tms, 0);
    for (let at = 0; at < width; ++at) {
      const bit = BigInt(at - lead);
      const inside = at >= lead;
      clock(inside ? Number(sent >> bit & 1n) : 0, at === width - 1 ? 1 : 0, 1, inside ? Number(before >> bit & 1n) : 0);
    }
    for (const tms of [1, 0]) clock(0, tms, 0);
    before = BigInt(data) << 2n | BigInt(address) << 34n;
  }
  write();
  raw(10);
  if (nibbles.length % 2) raw(10);
  send();
  while (pending > 0) receive();
  return entries;
}

// The search for the chips on the wire, as the first scans after a reset. Two TAPs answer with
// their ID codes, and the second one is then connected to the debug module.
function search(codes = [0x00017c25, 0x00017c25]) {
  const nibbles = [];
  const walk = (...steps) => { for (const tms of steps) nibbles.push(tms << 1); };
  const shift = (bits, capture) => bits.forEach((tdi, at) => nibbles.push(capture << 2 | (at === bits.length - 1 ? 2 : 0) | tdi));
  walk(1, 1, 1, 1, 1, 0, 1, 0, 0);
  const length = 96;
  shift(Array(length).fill(1), 1);
  walk(1, 0, 1, 1, 0, 0);
  shift([1, 1, 1, 1, 1, 1, 0, 0, 0, 1], 0);
  walk(1, 0);
  nibbles.push(10);
  if (nibbles.length % 2) nibbles.push(10);
  const sent = nibbles.map((one) => one.toString(16)).join('');
  const answer = Buffer.alloc(length / 8, 0xff);
  codes.forEach((code, at) => answer.writeUInt32LE(code, at * 4));
  return [{ t: 0, way: 'out', done: sent.length / 2, size: sent.length / 2, bytes: sent },
    { t: 1, way: 'in', done: answer.length, size: answer.length, bits: length, bytes: answer.toString('hex') }];
}

// The scans of one abstract command, and `error` is what abstractcs says after it. `program`
// goes into the program buffer first.
const register = { data0: 4, abstractcs: 22, command: 23, progbuf0: 32, progbuf1: 33 };
const scan = (op, name, data) => ({ op, data, address: register[name] ?? 0 });
const run = (command, error, { value, program } = {}) => [
  ...(program === undefined ? [] : [scan(2, 'progbuf0', program), scan(2, 'progbuf1', 0x00100073)]),
  ...(value === undefined ? [] : [scan(2, 'data0', value)]),
  scan(2, 'command', command), scan(1, 'abstractcs', 0x02000001 | error << 8), scan(0, '', 0),
];
// Reads one register, or one word of memory by way of s0 and the program buffer, as OpenOCD does.
const readRegister = (number, error = 0) => run(0x00220000 | number, error);
const readMemory = (address, error = 0) => [...run(0x00231008, 0, { value: address }), ...run(0x00240000, error, { program: 0x00042483 })];
// Clears the error of a command and looks whether it is gone.
const clearError = [scan(2, 'abstractcs', 0x700), scan(1, 'abstractcs', 0x02000001), scan(0, '', 0)];

module.exports = { batch, clearError, readMemory, readRegister, search };
