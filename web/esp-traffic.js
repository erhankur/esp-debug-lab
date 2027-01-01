// Turns the log of an Espressif USB JTAG adapter into JTAG scans, accesses to the debug
// module, and the work that they do together. It only reads what was recorded. What does not
// fit is given back as it came and is never guessed.
'use strict';

// Splits the adapter's log into entries, one for each USB transfer. Each has the time at
// which its first line arrived. A line below the bytes names each command, and it is
// compared with the bytes.
const names = ['000', '001', '010', '011', '100', '101', '110', '111', 'srst0', 'srst1', 'flush', 'rsv', 'rep0', 'rep1', 'rep2', 'rep3'];
class LogReader {
  constructor() {
    this.rest = '';
    this.open = null;
    this.entries = [];
  }

  add(part, t) {
    const lines = (this.rest + part).split('\n');
    this.rest = lines.pop();
    for (const line of lines) this.line(line, t);
  }

  line(line, t) {
    // The line about a new speed ends with a full stop in front of the next entry.
    const head = /^\.?(Wrote|Read) (\d+) of (\d+) bytes(?: \(\d+ \((\d+) bits\) were pending\))?/.exec(line);
    if (head) {
      if (this.open) this.finish('cut off');
      this.open = { t, way: head[1] === 'Wrote' ? 'out' : 'in', done: Number(head[2]), size: Number(head[3]), ...(head[4] && { bits: Number(head[4]) }), bytes: '', left: 2 };
      return;
    }
    const { open } = this;
    // The adapter driver also writes lone lines, such as one about its speed.
    if (!open) return;
    open.left--;
    const bytes = (text) => text.trim().replaceAll(' ', '').toLowerCase();
    if (open.way === 'out' && open.left === 1) open.bytes = bytes(line.slice(line.indexOf(' ', 3) + 1));
    if (open.left > 0) return;
    if (open.way === 'in') open.bytes = bytes(line);
    const right = /^[0-9a-f]*$/.test(open.bytes) && open.bytes.length === 2 * (open.way === 'out' ? open.size : open.done)
      && (open.way === 'in' || [...open.bytes].map((digit) => names[parseInt(digit, 16)]).join(' ') === line.trim());
    this.finish(right ? null : 'unreadable');
  }

  finish(bad) {
    const { left, ...entry } = this.open;
    // A line that is no list of bytes can hold anything.
    this.entries.push(bad ? { ...entry, bytes: /^[0-9a-f]*$/.test(entry.bytes) ? entry.bytes : '', bad } : entry);
    this.open = null;
  }

  take() {
    return this.entries.splice(0);
  }
}

const { next, shiftDr, shiftIr } = typeof Jtag === 'undefined' ? require('./jtag.js') : Jtag;
const fill = 'fill'; // Stands for a bit that only fills up a byte.
const irLength = 5; // All chips of Espressif use this length.
const instructions = { 1: 'IDCODE', 16: 'dtmcs', 17: 'dmi', 31: 'BYPASS' };
const registers = { 4: 'data0', 5: 'data1', 16: 'dmcontrol', 17: 'dmstatus', 18: 'hartinfo', 20: 'hawindowsel', 21: 'hawindow', 22: 'abstractcs', 23: 'command', 24: 'abstractauto',
  ...Object.fromEntries(Array.from({ length: 16 }, (_, index) => [32 + index, `progbuf${index}`])), 50: 'dmcs2', 56: 'sbcs', 57: 'sbaddress0', 60: 'sbdata0', 64: 'haltsum0' };

// Bits in the order they were sent, as a number. It is null if one of them is not known.
function value(bits, from = 0, width = bits.length - from) {
  let sum = 0;
  for (let index = from + width - 1; index >= from; --index) {
    if (bits[index] === null || bits[index] === undefined) return null;
    sum = sum * 2 + bits[index];
  }
  return sum;
}

// Follows the adapter's commands. It keeps its place between two calls, since a scan and
// its answer can lie in different transfers.
class Traffic {
  // `lead` and `tail` say how many other TAPs share the wire. OpenOCD knows them. They are needed
  // only until the first instruction scan, which shows the same.
  // A capture file can also say in which state the TAPs were, or that nobody knew it.
  constructor({ lead = 0, tail = 0, watchdogs = [], state = 1, instruction = null, lost = null } = {}) {
    this.taps = { lead, tail };
    this.selected = instruction === null ? null : instructions[instruction] ?? 'something else';
    this.reset = false; // Whether the TAPs were reset since the last instruction scan.
    this.state = state;
    this.lost = lost;
    this.ones = 0;
    this.last = null;
    this.repeats = 0;
    this.pending = []; // For each bit that was asked for, where it goes.
    this.count = 0; // All clocks so far, and all bits that were asked for with their fillers.
    this.asked = 0;
    this.ahead = 0; // Bits that the driver counts already, but asks for in the next transfer.
    this.scan = null;
    this.open = null; // The access whose answer comes with the next scan.
    this.work = new Work(watchdogs);
  }

  lose(why) {
    this.lost = why;
    this.scan = this.open = this.last = this.selected = null;
    this.pending = [];
    this.ones = this.ahead = 0;
    this.gaps?.push(this.at);
  }

  // `tell` hears from time to time how many entries are done.
  take(entries, tell = null) {
    this.items = [];
    this.at = 0;
    const breaks = [];
    this.gaps = []; // Where traffic was missed.
    for (const [index, entry] of entries.entries()) {
      this.at = index;
      if (entry.way === 'break') breaks.push(index);
      if (tell && index % 1000 === 0) tell(index);
      if (entry.way === 'out' || entry.way === 'in') this.transfer(entry);
      else if (entry.loses) this.lose(entry.loses);
    }
    const { items } = this;
    return { entries, items, groups: this.work.take(items, breaks, this.gaps) };
  }

  // A capture file has the result of each call, and exactly the bytes that were accepted. The
  // text log has neither, so there a transfer that was cut short ends the decoding.
  transfer(entry) {
    entry.clocks = 0;
    // Where the decoder stands, so that the signals can be rebuilt from here later.
    if (entry.way === 'out' && !entry.bad) entry.begin = { clock: this.count, state: this.lost ? null : this.state, last: this.last, repeats: this.repeats, ones: this.ones, asked: this.asked, due: this.pending.length };
    if (entry.bad || (entry.way === 'out' && entry.result === undefined && entry.done !== entry.size)) this.lose(entry.bad ?? 'partly sent');
    else if (entry.way === 'out') for (const digit of entry.bytes) this.command(parseInt(digit, 16), entry);
    else if (entry.drain) {
      if (entry.done > 0) this.lose('an answer came without a request');
      else return;
    } else this.receive(entry);
    if (entry.result) this.lose('this call failed');
    if (this.lost) entry.lost = this.lost;
  }

  command(code, entry) {
    if (this.ahead > 0 && code < 12) return this.lose('another number of bits was expected');
    if (code < 8) {
      this.last = code;
      this.repeats = 0;
      this.clock(code, entry);
    } else if (code >= 12) {
      const times = (code - 12) << (2 * this.repeats++);
      if (this.last === null && this.lost) return undefined;
      if (this.last === null || this.repeats > 6) return this.lose('a repeat of nothing');
      if (this.ahead > 0 && (this.ahead -= times) < 0) return this.lose('another number of bits was expected');
      for (let index = 0; index < times; ++index) this.clock(this.last, entry);
    } else {
      this.repeats = 0;
      // A flush fills the last byte with bits that mean nothing.
      if (code === 10) while (this.pending.length % 8 !== 0) this.ask(fill);
      else if (code === 11) this.lose('a reserved command');
    }
    return undefined;
  }

  ask(place) {
    this.pending.push(place);
    ++this.asked;
  }

  clock(code, entry) {
    const [tdi, tms, capture] = [code & 1, code >> 1 & 1, code >> 2 & 1];
    ++entry.clocks;
    const number = this.count++;
    this.ones = tms ? this.ones + 1 : 0;
    if (this.lost) {
      // Five clocks with TMS = 1 reset every TAP, so from there the state is known again.
      if (this.ones < 5) return;
      this.lost = null;
      this.state = 0;
      this.reset = true;
      return;
    }
    if (this.state === shiftDr || this.state === shiftIr) {
      this.scan ??= { ir: this.state === shiftIr, sent: [], got: [], waiting: 0, from: this.at, first: number };
      this.scan.last = number;
      if (capture) {
        this.ask({ scan: this.scan, bit: this.scan.sent.length });
        ++this.scan.waiting;
      }
      this.scan.sent.push(tdi);
      this.scan.got.push(null);
    } else if (capture) this.ask(null);
    this.state = next[this.state][tms];
    if (this.state === 0) {
      this.selected = null;
      this.reset = true;
    }
    if ((this.state === 8 || this.state === 15) && this.scan) {
      const { scan } = this;
      this.scan = null;
      this.finish(scan);
      if (scan.waiting === 0) scan.read?.(scan.got);
    }
  }

  receive(entry) {
    if (this.lost) return;
    // The driver counts the bits that it still expects. Another number here means that this
    // decoder missed something. In a long batch the driver reads while it writes a repeated
    // command, and counts all repeats. The missing ones must then begin the next transfer.
    if (entry.bits !== undefined) {
      const more = entry.bits - this.pending.filter((one) => one !== fill).length;
      const repeated = this.last !== null && this.last >= 4 && more < 1024;
      if (more !== this.ahead && (more < 0 || this.ahead > 0 || !repeated)) return void this.lose('another number of bits was expected');
      this.ahead = more;
    }
    entry.first = this.asked - this.pending.length;
    for (let index = 0; index < entry.bytes.length; index += 2) {
      const byte = parseInt(entry.bytes.slice(index, index + 2), 16);
      for (let bit = 0; bit < 8 && this.pending.length > 0; ++bit) {
        const place = this.pending.shift();
        if (place === null || place === fill) continue;
        place.scan.since ??= this.at;
        place.scan.got[place.bit] = byte >> bit & 1;
        if (--place.scan.waiting === 0 && place.scan.ended) place.scan.read?.(place.scan.got);
      }
    }
  }

  // A scan has ended. Its answer may still be on the way. Bits that OpenOCD did not ask for
  // stay null in it.
  finish(scan) {
    const { sent, ir, from, first, last } = scan;
    const item = { ir, from, to: this.at, bits: sent.length, first, last };
    scan.ended = true;
    this.items.push(item);
    if (ir) {
      this.select(sent, item);
      return;
    }
    const { lead, tail } = this.taps;
    const width = sent.length - lead - tail;
    // No other register of the debug transport is longer than 32 bits. A chain scan is, but
    // it comes after a reset, which leaves another register selected.
    if (this.selected === null && !this.reset && width > 34 && width <= 64) this.selected = 'dmi';
    if (this.selected === 'dmi' && width > 34 && width <= 66) {
      const part = (bits) => ({ op: value(bits, lead, 2), data: value(bits, lead + 2, 32), address: value(bits, lead + 34, width - 34) });
      const request = part(sent);
      // The answer of the access before this one comes back with this scan.
      const before = this.open;
      this.open = null;
      item.lead = lead;
      item.width = width - 34;
      if (before) before.carrier = this.items.length - 1;
      scan.read = (got) => {
        const answer = part(got);
        if (before) before.answer = answer;
        else if (request.op === 0) item.answer = answer;
        const target = before ?? item;
        target.back = this.at;
        target.since = scan.since;
      };
      if (request.op === 0) {
        item.k = 'fetch';
        item.for = before ? this.items.lastIndexOf(before) : -1;
        return;
      }
      Object.assign(item, { k: 'access', ...request, write: request.op === 2, register: registers[request.address] ?? `0x${request.address.toString(16)}`, answer: null });
      this.open = item;
      return;
    }
    if (this.selected === 'dtmcs' && width === 32) {
      Object.assign(item, { k: 'dtmcs', lead, data: value(sent, lead, 32), answer: null });
      scan.read = (got) => {
        item.answer = value(got, lead, 32);
        item.back = this.at;
        item.since = scan.since;
      };
      return;
    }
    Object.assign(item, { k: 'scan', sent: sent.join('') });
    scan.read = (got) => {
      item.got = got.join('');
      item.back = this.at;
      item.since = scan.since;
    };
  }

  // Every TAP but one gets BYPASS, which is all ones. The first bits go to the TAP next to
  // the end of the wire, so the bits of that one also come back first.
  select(sent, item) {
    this.reset = false;
    const parts = [];
    for (let at = 0; at + irLength <= sent.length; at += irLength) parts.push(value(sent, at, irLength));
    const chosen = parts.filter((one) => one !== 31);
    item.k = 'select';
    if (sent.length % irLength !== 0 || chosen.length !== 1) {
      this.selected = 'something else';
      item.k = 'scan';
      item.sent = sent.join('');
      return;
    }
    const lead = parts.indexOf(chosen[0]);
    this.taps = { lead, tail: parts.length - lead - 1 };
    item.lead = lead;
    this.selected = item.name = instructions[chosen[0]] ?? `0x${chosen[0].toString(16).padStart(2, '0')}`;
    item.value = chosen[0];
  }
}

const general = ['zero', 'ra', 'sp', 'gp', 'tp', 't0', 't1', 't2', 's0', 's1', ...Array.from({ length: 8 }, (_, index) => `a${index}`),
  ...Array.from({ length: 10 }, (_, index) => `s${index + 2}`), 't3', 't4', 't5', 't6'];
const csrs = { 0x300: 'mstatus', 0x301: 'misa', 0x304: 'mie', 0x305: 'mtvec', 0x340: 'mscratch', 0x341: 'mepc', 0x342: 'mcause', 0x343: 'mtval', 0x344: 'mip',
  0x7a0: 'tselect', 0x7a1: 'tdata1', 0x7a2: 'tdata2', 0x7a3: 'tdata3', 0x7a4: 'tinfo', 0x7b0: 'dcsr', 0x7b1: 'dpc', 0xc22: 'vlenb', 0xfb0: 'mtopi', 0xf11: 'mvendorid', 0xf12: 'marchid', 0xf13: 'mimpid', 0xf14: 'mhartid' };
const registerName = (number) => (number >= 0x1000 && number < 0x1020 ? general[number - 0x1000] : csrs[number] ?? (number < 0x1000 ? `CSR 0x${number.toString(16)}` : `register 0x${number.toString(16)}`));

// A load or store in the program buffer, in its 32-bit or its 16-bit form. OpenOCD writes
// these with an offset of zero.
function memoryInstruction(word) {
  const size = [1, 2, 4][word >>> 12 & 3];
  if ((word & 0x7f) === 0x03 && word >>> 20 === 0 && size) return { store: false, size, base: word >>> 15 & 31, other: word >>> 7 & 31 };
  if ((word & 0x7f) === 0x23 && word >>> 25 === 0 && (word >>> 7 & 31) === 0 && size) return { store: true, size, base: word >>> 15 & 31, other: word >>> 20 & 31 };
  return null;
}
const isFence = (word) => (word & 0x7f) === 0x0f;

// Reads that only look at what is there, mostly while OpenOCD connects.
const checks = { dmcontrol: 'check the debug module', hartinfo: 'check hart features' };

// The hart that dmcontrol selects. OpenOCD writes all ones only to see how many harts there can be.
function hartOf(data) {
  const hart = (data >>> 6 & 0x3ff) << 10 | data >>> 16 & 0x3ff;
  return hart === 0xfffff ? null : hart;
}

// Accesses that no command followed. Only writes can prepare one.
function leftover(items) {
  if (items.some((one) => one.write)) return 'prepare a command';
  const reads = [...new Set(items.map((one) => (one.k === 'dtmcs' ? 'dtmcs' : one.register)).filter(Boolean))];
  return reads.length > 0 ? `read ${reads.join(' and ')}` : `select ${items.at(-1).name}`;
}

// Puts accesses together that do one thing, such as writing one word of memory. Nothing is
// dropped, so every group leads to its accesses and those to their bytes.
class Work {
  constructor(watchdogs) {
    this.watchdogs = new Set(watchdogs.map((one) => one >>> 0));
    this.program = []; // Each write makes a new list, so an access can keep the one of its time.
    this.fresh = false; // Whether the debug module was in reset and has had no command since.
    this.forget();
  }

  // After a gap nobody knows what the debug module and the hart hold.
  forget() {
    this.program = [];
    this.hart = null;
    this.window = 0; // The harts that hawindow chooses, one bit for each.
    this.known = {}; // Values that the debugger put into registers, for each hart.
    this.data = null;
    this.address = null;
    this.bus = { size: 4, steps: false }; // How sbcs set up the system bus.
    this.fresh = false;
  }

  // No step goes on across a break, since what came after it is a new attempt.
  take(items, breaks = [], gaps = []) {
    this.groups = [];
    this.now = null;
    this.before = [];
    const rest = () => { if (this.before.length > 0) this.begin('other', 'other', leftover(this.before.map((index) => items[index]))); };
    let next = 0;
    let gap = 0;
    for (const [index, item] of items.entries()) {
      if (item.from >= gaps[gap]) {
        this.forget();
        while (item.from >= gaps[gap]) ++gap;
      }
      if (item.from > breaks[next]) {
        rest();
        this.now = null;
        while (item.from > breaks[next]) ++next;
      }
      if (item.k !== 'fetch') this.item(item, index);
    }
    rest();
    if (gap < gaps.length) this.forget();
    // A scan that only fetches an answer belongs to the access that asked for it.
    const owner = new Map(this.groups.flatMap((group) => group.items.map((index) => [index, group])));
    for (const [index, item] of items.entries()) {
      if (item.k === 'fetch') (owner.get(item.for) ?? this.begin('other', 'other', 'fetch an answer')).items.push(index);
    }
    for (const group of this.groups) {
      group.items.sort((one, other) => one - other);
      const all = group.items.map((index) => items[index]);
      // A write of 1 MB is one step with tens of thousands of accesses, which is too much for
      // the arguments of one call.
      group.from = all.reduce((least, one) => Math.min(least, one.from), Infinity);
      group.to = all.reduce((most, one) => Math.max(most, one.back ?? one.to), 0);
      group.busy = all.some((one) => one.k === 'access' && one.answer?.op === 3);
    }
    return this.groups;
  }

  begin(kind, cause, text) {
    this.now = { kind, cause, text, items: this.before };
    this.before = [];
    this.groups.push(this.now);
    return this.now;
  }

  // Only a chip with several harts needs the number.
  which(data = 0) {
    const many = data >>> 26 & 1 ? Array.from({ length: 32 }, (_, hart) => hart).filter((hart) => hart === this.hart || this.window >>> hart & 1) : [];
    return many.length > 1 ? `harts ${many.join(', ')}` : this.hart ? `hart ${this.hart}` : 'hart';
  }

  item(item, index) {
    const { now } = this;
    const add = () => (now && this.before.length === 0 ? now.items : this.before).push(index);
    if (item.k === 'select' || item.k === 'dtmcs') {
      // OpenOCD clears an error of the transport or looks for one, and then goes on.
      if (now?.kind === 'control') now.items.push(index);
      else this.before.push(index);
      return;
    }
    if (item.k === 'scan') {
      // OpenOCD reads the ID codes of all chips in one long scan, and then tests the
      // instruction registers. Nothing is known about any other scan.
      const search = !item.ir && item.bits > 64;
      if (search ? now?.kind !== 'chain' : now?.kind !== 'scan' && !(now?.kind === 'chain' && item.ir)) {
        if (search) this.begin('chain', 'control', 'look for the chips on the wire');
        else this.begin('scan', 'other', 'an unknown scan');
      }
      this.now.items.push(...this.before.splice(0), index);
      return;
    }
    const { register, write, data } = item;
    // The debug module did not do what it refused, or what came while it was busy.
    const refused = Boolean(item.answer?.op);
    if (register === 'hawindow' && write && !refused) this.window = data;
    if (/^progbuf\d/.test(register) && write) {
      if (!refused) {
        this.program = [...this.program];
        this.program[Number(register.slice(7))] = data;
        item.program = this.program;
      }
      this.before.push(index);
    } else if (register === 'data0' && write) {
      if (!refused) this.data = data;
      if (now?.auto) {
        // The program runs again by itself, with this value and at the next address.
        if (!refused) ++now.count;
        now.items.push(...this.before.splice(0), index);
      } else this.before.push(index);
    } else if (register === 'command' && write) {
      if (!refused && data >>> 24 === 0 && data >>> 18 & 1) item.program = this.program;
      this.command(item, index);
    } else if (register === 'dmcontrol' && write) {
      if (!(data & 1) && !refused) {
        // This resets the debug module.
        this.program = [];
        this.bus = { size: 4, steps: false };
        this.fresh = true;
      }
      this.before.push(index);
      const last = this.hart;
      if (!refused) this.hart = hartOf(data);
      const select = last !== null && this.hart !== null && this.hart !== last;
      const ask = data >>> 31 ? `request ${this.which(data)} halt` : data >>> 30 & 1 ? `request ${this.which(data)} resume` : null;
      if (!ask && !(data >>> 1 & 1) && !select && now?.kind === 'control') now.items.push(...this.before.splice(0));
      else this.begin('control', 'control', ask ?? (data >>> 1 & 1 ? 'reset the chip' : select ? `select hart ${this.hart}` : 'set up the debug module'));
    } else if (register === 'dmstatus') {
      if (now?.kind !== 'control') {
        this.begin('control', 'control', `read ${this.which()} state`);
        this.now.items.push(index);
      } else now.items.push(...this.before.splice(0), index);
    } else if (register.startsWith('sb')) {
      if (register === 'sbaddress0' && write && !refused) this.address = data;
      if (register === 'sbcs' && write && !refused) this.bus = { size: 1 << (data >>> 17 & 7), steps: (data >>> 16 & 1) === 1 };
      const look = !write && register !== 'sbdata0';
      if (look && now?.kind !== 'bus') {
        if (now?.kind !== 'look') this.begin('look', 'memory', 'check the system bus');
      } else if (now?.kind !== 'bus' || (register === 'sbcs' && write) || (register === 'sbdata0' && now.count && now.store !== write)) this.begin('bus', 'memory', register === 'sbdata0' ? `${write ? 'write' : 'read'} memory` : 'set up the system bus');
      this.now.items.push(...this.before.splice(0), index);
      if (register === 'sbdata0' && !refused) {
        // The step has the name of its first word, and counts the others.
        const { size, steps } = this.bus;
        if (!this.now.count) this.name(this.now, write, this.address, size, write ? data : undefined);
        else if (write && this.watchdogs.has(this.address >>> 0)) this.now.cause = 'watchdogs';
        this.now.store = write;
        this.now.count = (this.now.count ?? 0) + 1;
        if (steps && this.address !== null) this.address = (this.address + size) >>> 0;
      }
    } else if (register === 'abstractauto' && write) {
      if (now) now.auto = (data & 1) === 1 && now.kind === 'memory';
      add();
    } else if (register === 'abstractcs' && !write && this.fresh) {
      // It can say nothing about a command yet, only how large the buffer is.
      if (now?.kind !== 'size') this.begin('size', 'control', 'check the program buffer size');
      this.now.items.push(...this.before.splice(0), index);
    } else if (register === 'abstractcs' || (register === 'data0' && !write)) {
      if (register === 'data0' && now?.kind === 'register' && now.reads) now.answer = index;
      if (register === 'data0' && now?.kind === 'memory' && !now.store) (now.words ??= []).push(index);
      if (now) now.items.push(...this.before.splice(0), index);
      else this.before.push(index);
    } else {
      // An inactive debug module is in reset, so it has run no command.
      if (register === 'dmcontrol' && item.answer?.op === 0 && !(item.answer.data & 1)) this.fresh = true;
      const check = write ? undefined : checks[register];
      this.begin('other', check ? 'control' : 'other', check ?? `${write ? 'write' : 'read'} ${register}`);
      this.now.items.push(index);
    }
  }

  name(group, store, address, size, data) {
    const word = (one) => `0x${(one >>> 0).toString(16).padStart(8, '0')}`;
    if (address === undefined || address === null) return;
    group.store = store;
    group.address = address;
    group.text = `${store ? 'write' : 'read'} memory ${word(address)}${data === undefined || data === null ? '' : ` = 0x${data.toString(16)}`}`;
    group.size = size;
    if (store && this.watchdogs.has(address >>> 0)) group.cause = 'watchdogs';
  }

  // An abstract command moves one register, runs the program buffer, or does both.
  command({ data, answer }, index) {
    const [transfer, write, run, number] = [data >>> 17 & 1, data >>> 16 & 1, data >>> 18 & 1, data & 0xffff];
    this.before.push(index);
    this.fresh = false;
    if (data >>> 24 !== 0) return void this.begin('other', 'other', 'run an abstract command');
    const register = number - 0x1000;
    if (transfer && write && !answer?.op) (this.known[this.hart] ??= {})[register] = this.data;
    const last = this.now;
    const memory = run ? memoryInstruction(this.program[0] ?? 0) : null;
    if (memory) {
      // The step before this one put the address into a register, so both are one piece.
      const known = this.known[this.hart] ?? {};
      const address = known[memory.base];
      if (last?.kind === 'register' && last.number === memory.base + 0x1000 && last.writes) {
        this.before.unshift(...this.groups.pop().items);
      }
      this.begin('memory', 'memory', memory.store ? 'write memory' : 'read memory');
      this.now.count = 1;
      this.name(this.now, memory.store, address, memory.size, memory.store ? known[memory.other] : undefined);
      return undefined;
    }
    if (run && isFence(this.program[0] ?? 0)) {
      // OpenOCD ends each write to memory with a fence.
      if (last?.kind === 'memory') last.items.push(...this.before.splice(0));
      else this.begin('fence', 'memory', 'execute fence');
      return undefined;
    }
    if (!transfer) return void (run ? this.begin('program', 'other', 'run the program buffer') : this.begin('other', 'other', 'an empty command'));
    const name = registerName(number);
    const cause = /^t(select|data\d|info)$/.test(name) ? 'triggers' : 'registers';
    this.begin('register', cause, `${write ? 'write' : 'read'} register ${name}${write && this.data !== null ? ` = 0x${this.data.toString(16)}` : ''}${run ? ', then run the program buffer' : ''}`);
    Object.assign(this.now, { number, writes: write === 1, reads: write === 0 });
    return undefined;
  }
}

if (typeof module !== 'undefined') module.exports = { LogReader, Traffic, memoryInstruction, registerName };
