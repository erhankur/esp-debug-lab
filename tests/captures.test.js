// Capture files without a page. The synthetic captures cover a cut, a full buffer, failed calls
// and everything else that a file can say about itself.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const EspCapture = require('../web/esp-capture.js');
const EspBytes = require('../web/esp-bytes.js');
const EspTree = require('../web/esp-tree.js');
const EspTime = require('../web/esp-time.js');
const { debugRegisters } = require('../web/debug-registers.js');
const { Traffic } = require('../web/esp-traffic.js');
const EspSignals = require('../web/esp-signals.js');
const Scans = require('../web/scans.js');
const ProgramBuffer = require('../web/program-buffer.js');
const { checkSignals } = require('./signals.js');
const { batch } = require('./esp/adapter.js');

const bytes = (name) => fs.readFileSync(path.join(__dirname, 'esp', 'captures', `${name}.oujt`));
const open = (name) => EspCapture.decode(EspCapture.read(bytes(name)), name, Traffic);
const accesses = (recording) => recording.items.filter((one) => one.k === 'access').map((one) => `${one.write ? 'write' : 'read'} ${one.register}`);
const lost = (recording) => recording.entries.map((one) => one.lost ?? null);

test('a complete capture gives its transfers, times, marks and accesses', () => {
  const one = open('halt');
  assert.equal(one.file.outcome, 'complete');
  assert.deepEqual(one.file.warnings, []);
  assert.equal(one.file.synthetic, true);
  assert.equal(one.speed, 24000);
  const [mark, out, back] = one.entries;
  assert.deepEqual([mark.way, mark.text, mark.t], ['mark', 'halt begin', 100]);
  assert.deepEqual([out.number, out.way, out.purpose, out.done, out.size, out.called, out.t, out.result, out.bits > 0], [1, 'out', 'Flush', 21, 21, 100, 220, 0, true]);
  assert.deepEqual([back.number, back.purpose, back.bytes, back.bits], [2, 'Response', 'a1700000', 32]);
  assert.equal(one.entries.at(-1).text, 'halt end');
  assert.equal(one.time, 11750);
  assert.deepEqual(accesses(one), ['read dmstatus', 'write dmcontrol', 'read dmstatus', 'write dmcontrol']);
  assert.ok(lost(one).every((why) => why === null));
  assert.deepEqual(one.file.chain.taps.map((tap) => [tap.name, tap.instruction, tap.bypassed]), [['esp32c5.tap0', 0x1f, true], ['esp32c5.tap1', 0x11, false]]);
});

test('scans that cross transfers are put together', () => {
  const one = open('split-repeat');
  assert.equal(accesses(one).length, 64);
  assert.ok(one.items.filter((item) => item.k === 'access').every((item) => item.answer?.data !== null && item.answer));
  assert.ok(one.items.some((item) => item.to > item.from));
});

test('a transfer in slices is decoded from the accepted bytes', () => {
  const one = open('partial-transfers');
  const [first, second, empty] = one.entries;
  assert.ok(first.done < first.size && first.refused.length === 2 * (first.size - first.done));
  assert.equal(second.offset, first.done);
  assert.equal(empty.done, 0);
  assert.deepEqual(accesses(one), ['read dmstatus']);
  assert.ok(lost(one).every((why) => why === null));
});

test('after a failed read nothing is guessed until the TAPs are reset', () => {
  const one = open('failed-in');
  const failed = one.entries.find((entry) => entry.result);
  assert.equal(EspCapture.resultOf(failed.result), 'TIMEOUT');
  assert.equal(failed.lost, 'this call failed');
  assert.deepEqual(one.entries.filter((entry) => entry.way === 'break').map((entry) => entry.text), ['USB recovery started', 'USB recovery succeeded']);
  assert.equal(accesses(one).length, 2);
  assert.equal(one.items.filter((item) => item.k === 'access').filter((item) => item.answer).length, 1, 'only the second has an answer');
  assert.equal(one.entries.at(-1).lost, undefined);
  assert.equal(one.speed, 24000);
  // The step before the recovery has no answer from after it.
  const [first, second] = one.entries.map((entry, index) => [entry, index]).filter(([entry]) => entry.way === 'break').map(([, index]) => index);
  assert.ok(one.groups.every((group) => group.to < first || group.from > second), 'no step goes on across a recovery');
});

test('what cannot be known stays marked with its reason', () => {
  assert.deepEqual(lost(open('unsynchronized-start')).slice(1), Array(2).fill('the recording began in the middle of the traffic'));
  const pins = open('control-reset');
  assert.deepEqual(pins.entries.map((one) => one.purpose), ['Flush', 'Flush', 'SETIO', 'GETTDO', 'SETDIV', 'Flush']);
  assert.equal(pins.entries.at(-1).lost, 'a reserved command');
  assert.equal(accesses(open('early-start')).length, 1, 'a reset gives the place back');
  const drains = open('write-only-drain').entries.filter((one) => one.drain);
  assert.deepEqual(drains.map((one) => one.lost ?? null), [null, null, 'an answer came without a request']);
  const bare = open('metadata-only');
  assert.ok(bare.entries.every((one) => one.bytes === '' && one.lost === 'the file has no bytes'));
  assert.match(bare.file.warnings[0], /no bytes/);
});

// A synthetic capture whose chain record is changed before it is read.
const withChain = (name, change) => {
  const copy = Buffer.from(bytes(name));
  let at = 16;
  while (copy.readUInt16LE(at) !== 2) at = Math.ceil((at + 16 + copy.readUInt32LE(at + 4)) / 8) * 8;
  const taps = [];
  for (let left = copy.readUInt16LE(at + 26), place = at + 32; left > 0; --left) {
    taps.push(place);
    place += 32 + Math.ceil(copy[place + 3] / 8) * 8;
  }
  change(copy, { record: at, state: at + 24, taps });
  return EspCapture.decode(EspCapture.read(copy), name, Traffic);
};
const marks = { known: 2, bypassed: 4 };
const bypassAll = (copy, { taps }) => {
  for (const tap of taps) {
    copy[tap + 2] |= marks.known | marks.bypassed;
    copy.writeBigUInt64LE(0x1fn, tap + 16);
  }
};

test('a capture that begins with every TAP in bypass is decoded from its first scan', () => {
  const one = withChain('halt', bypassAll);
  assert.deepEqual(one.file.chain.taps.map((tap) => [tap.instruction, tap.bypassed]), [[0x1f, true], [0x1f, true]]);
  assert.ok(lost(one).every((why) => why === null));
  const usual = open('halt');
  assert.equal(one.items[0].k, 'select', 'the first scan chooses a register');
  assert.deepEqual(one.items, usual.items);
  assert.deepEqual(one.groups, usual.groups);
  assert.ok(checkSignals(one) > 0);
});

test('a data scan in bypass is no access to the debug module', () => {
  // This capture begins with the scans of an access, and no instruction scan comes before them.
  assert.deepEqual(accesses(open('status-read')), ['read dmstatus']);
  const one = withChain('status-read', bypassAll);
  assert.deepEqual(one.items.map((item) => [item.k, item.bits]), [['scan', 45], ['scan', 45]]);
  assert.ok(lost(one).every((why) => why === null));
});

test('a chain that does not say enough leaves the start unknown', () => {
  const changes = {
    'an unknown TAP state': (copy, { state }) => { copy[state] = 255; },
    'an unknown instruction': (copy, { taps }) => { copy[taps[0] + 2] &= ~(marks.known | marks.bypassed); },
    'two selected TAPs': (copy, { taps }) => { copy[taps[0] + 2] &= ~marks.bypassed; },
    'no TAP on the wire': (copy, { taps }) => { for (const tap of taps) copy[tap + 2] &= ~1; },
    'no chain': (copy, { record }) => { copy.writeUInt16LE(99, record); },
  };
  for (const [name, change] of Object.entries(changes)) {
    const one = withChain('status-read', change);
    assert.equal(one.items.length, 0, name);
    assert.deepEqual(lost(one).filter(Boolean), Array(2).fill('the state of the TAPs is not known here'), name);
  }
});

test('every file ends as its manifest says', () => {
  const { files } = JSON.parse(fs.readFileSync(path.join(__dirname, 'esp', 'captures', 'manifest.json'), 'utf8'));
  assert.equal(files.length, 18);
  for (const { name, outcome, records } of files) {
    if (outcome === 'unsupported') continue;
    const file = EspCapture.read(bytes(name.replace('.oujt', '')));
    assert.deepEqual([file.outcome, file.records], [outcome, records], name);
  }
});

test('a damaged file shows everything before the damage and says so', () => {
  for (const [name, outcome, transfers, words] of [['truncated', 'incomplete', 1, /ends before/], ['header-only', 'incomplete', 0, /ends before/], ['short-body', 'malformed', 0, /damaged/],
    ['trailing-data', 'malformed', 2, /goes on/], ['overflow', 'complete', 1, /3 records are missing, among them/], ['newer-minor', 'complete', 2, /does not know.*0\.2/]]) {
    const one = open(name);
    assert.equal(one.file.outcome, outcome, name);
    assert.equal(one.entries.filter((entry) => entry.number).length, transfers, name);
    assert.match(one.file.warnings.join(' '), words, name);
  }
  // A cut at any byte must never throw or invent a transfer.
  const whole = bytes('halt');
  for (let end = 16; end < whole.length; end += 7) assert.ok(EspCapture.decode(EspCapture.read(whole.subarray(0, end)), 'cut', Traffic).entries.length <= 14);
});

test('a file that ESP Debug Lab cannot read is refused with a reason', () => {
  assert.throws(() => EspCapture.read(bytes('newer-major')), /version 1\.0/);
  assert.throws(() => EspCapture.read(bytes('ring')), /ring mode/);
  assert.throws(() => EspCapture.read(new Uint8Array(100)), /no USB\/JTAG capture/);
  assert.throws(() => EspCapture.read(new Uint8Array(3)), /no USB\/JTAG capture/);
});

const drawn = EspTime.prepare;
// All rows of an open list stand in the order of their times.
const inOrder = ({ kind, ref }, { entries }) => {
  const times = ref.filter((_, at) => kind[at] === EspTree.kinds.usb || kind[at] === EspTree.kinds.entry);
  return times.every((index, at) => at === 0 || index > times[at - 1]) || entries.length === 0;
};
const nothing = () => ({ groups: new Set(), bundles: new Set() });
const everything = ({ groups, tree }) => ({ groups: new Set(groups.keys()), bundles: new Set(tree.bundles.keys()) });

test('every transfer stands once in the tree, below what it carried', () => {
  for (const name of ['halt', 'split-repeat', 'failed-in', 'control-reset', 'unsynchronized-start', 'metadata-only', 'write-only-drain']) {
    const one = drawn(open(name));
    const { kind, ref } = EspTree.rows(one, everything(one));
    const shown = ref.filter((_, at) => kind[at] === EspTree.kinds.usb || kind[at] === EspTree.kinds.entry);
    assert.deepEqual([...shown].sort((a, b) => a - b), one.entries.map((_, index) => index), name);
    assert.ok(inOrder({ kind, ref }, one), `${name} is in order`);
    // An answer that only fetches is part of its question. All others have a row.
    const items = ref.filter((_, at) => kind[at] === EspTree.kinds.item);
    assert.deepEqual([...items].sort((a, b) => a - b), one.items.map((_, index) => index).filter((index) => one.items[index].k !== 'fetch'), name);
  }
  const halt = drawn(open('halt'));
  const closed = EspTree.rows(halt, nothing());
  assert.ok(closed.kind.every((one) => one === EspTree.kinds.group || one === EspTree.kinds.entry));
  assert.ok(closed.ref.some((index, at) => closed.kind[at] === EspTree.kinds.entry && halt.entries[index].text === 'halt end'), 'marks stay when all is closed');
  const one = EspTree.rows(halt, { groups: new Set([0]), bundles: new Set() });
  assert.ok(one.kind.length > closed.kind.length);
});

test('the times of the calls and between them are the whole recording', () => {
  for (const name of ['halt', 'split-repeat', 'failed-in', 'control-reset', 'write-only-drain', 'truncated', 'header-only']) {
    const one = drawn(open(name));
    const sum = EspTime.summary(one);
    for (const key of ['causes', 'kinds']) assert.ok(Math.abs(sum[key].reduce((total, part) => total + part.time, 0) - one.time) < 0.01, `${name} ${key}`);
    for (const [at, part] of one.stretches.entries()) assert.equal(part.from, one.stretches[at - 1]?.to ?? 0);
  }
  const sum = EspTime.summary(drawn(open('halt')));
  const time = (name) => sum.kinds.find((one) => one.name === name).time;
  assert.deepEqual([time('out'), time('in')], [720, 750]);
  assert.equal(sum.trips, 6);
  assert.equal(sum.causes.find((one) => one.name === 'pause').time, 10015);
});

test('each byte of a transfer has a meaning', () => {
  const { entries } = open('halt');
  const [high, low] = EspBytes.commands(entries, 1, 0);
  assert.deepEqual([high.code, low.code], [2, 0xd]);
  assert.match(high.text, /TMS 1 and TDI 0/);
  assert.match(low.text, /^1 more of the last clock, which had TMS 1/);
  assert.deepEqual(EspBytes.captured(entries[2], 0), [1, 0, 0, 0, 0, 1, 0, 1]);
  // The clocks of all bytes are those that the decoder counted, also when a transfer begins
  // with a repeat.
  for (const name of ['halt', 'split-repeat']) {
    const one = open(name);
    for (const [index, entry] of one.entries.entries()) {
      if (entry.way !== 'out') continue;
      const clocks = Array.from({ length: entry.done }, (_, byte) => EspBytes.commands(one.entries, index, byte)).flat().reduce((sum, part) => sum + part.clocks, 0);
      assert.equal(clocks, entry.clocks, `${name} ${index}`);
    }
  }
});

test('a step with very many accesses is put together', () => {
  // One question of the halt capture, asked again and again without a reset.
  const one = open('split-repeat');
  const items = Array.from({ length: 200000 }, (_, index) => ({ ...one.items.find((item) => item.k === 'access'), from: index, to: index, back: index }));
  const [group] = new Traffic().work.take(items).sort((a, b) => b.items.length - a.items.length);
  assert.ok(group.items.length > 150000, `${group.items.length} accesses`);
  assert.equal(group.to, items.length - 1);
});

test('reads that only check something say what they check', () => {
  const access = (register, write, data = 0) => ({ k: 'access', register, write, data, op: write ? 2 : 1, answer: { op: 0, data }, from: 0, to: 0 });
  const steps = new Traffic().work.take([access('dmcontrol', false), access('dmcontrol', true, 1), access('hartinfo', false), access('hartinfo', true), access('haltsum0', false)]);
  assert.deepEqual(steps.map((one) => [one.text, one.cause]), [['check the debug module', 'control'], ['set up the debug module', 'control'],
    ['check hart features', 'control'], ['write hartinfo', 'other'], ['read haltsum0', 'other']]);
});

test('a step says only what its accesses do', () => {
  const access = (register, write = false, data = 0) => ({ k: 'access', register, write, data, op: write ? 2 : 1, answer: { op: 0, data }, from: 0, to: 0 });
  const scan = (bits, ir = false) => ({ k: 'scan', bits, ir, from: 0, to: 0 });
  const names = (...items) => new Traffic().work.take(items).map((one) => one.text);
  const reset = access('dmcontrol', true, 0);
  const command = access('command', true, 0x241000);
  assert.deepEqual(names(access('sbcs'), access('sbcs')), ['check the system bus']);
  assert.deepEqual(names(access('sbcs'), access('sbcs', true)), ['check the system bus', 'set up the system bus']);
  assert.deepEqual(names(access('sbcs', true), access('sbaddress0', true, 0x40), access('sbdata0'), access('sbcs')), ['read memory 0x00000040']);
  // Only after a reset of the debug module is it certain that no command came before.
  assert.deepEqual(names(reset, access('sbcs'), access('abstractcs')), ['set up the debug module', 'check the system bus', 'check the program buffer size']);
  assert.deepEqual(names(access('dmcontrol'), access('sbcs'), access('abstractcs')), ['check the debug module', 'check the system bus', 'check the program buffer size']);
  assert.deepEqual(names(access('dmcontrol', false, 1), access('sbcs'), access('abstractcs')), ['check the debug module', 'check the system bus']);
  assert.deepEqual(names(access('sbcs'), access('abstractcs')), ['check the system bus']);
  assert.deepEqual(names(reset, command, access('abstractcs')), ['set up the debug module', 'run the program buffer']);
  assert.deepEqual(names(scan(640), scan(12, true)), ['look for the chips on the wire']);
  assert.deepEqual(names(scan(2), scan(10, true), scan(640)), ['an unknown scan', 'look for the chips on the wire']);
  assert.deepEqual(names(access('data0'), access('abstractcs')), ['read data0 and abstractcs']);
  assert.deepEqual(names(access('data0', true)), ['prepare a command']);
  assert.deepEqual(names({ k: 'select', name: 'dmi', from: 0, to: 0 }), ['select dmi']);
});

test('a step knows the program that it ran, and how it ended', () => {
  const access = (register, write, data, from = 0) => ({ k: 'access', register, write, data: write ? data : 0, op: write ? 2 : 1, answer: { op: 0, data }, from, to: from });
  const known = new Map([[0xc2202473, 'csrr s0,vlenb'], [0x100073, 'ebreak'], [0x100f, 'fence.i']]);
  const run = (error, from) => [access('command', true, 0x241000, from), access('abstractcs', false, 0x2000001 | error << 8, from)];
  const items = [access('progbuf0', true, 0xc2202473), access('progbuf1', true, 0x100073), ...run(3), access('progbuf0', true, 0x100f), ...run(0), ...run(0, 5), access('dmcontrol', true, 0, 5), ...run(0, 5)];
  new Traffic().work.take(items, [], [4]);
  const programs = items.filter((one) => one.register === 'command').map((one) => ProgramBuffer.reached(one.program, known).map((each) => each.text));
  assert.deepEqual(programs, [['csrr s0,vlenb', 'ebreak'], ['fence.i', 'ebreak'], [], []], 'an old word stays, but not across a gap or a reset of the debug module');
  assert.deepEqual(ProgramBuffer.runs(items.slice(0, 7)).map((one) => [one.count, one.outcome]), [[1, 'It stopped with an exception.'], [1, 'It ran to its end.']]);
  assert.deepEqual(ProgramBuffer.runs([...run(0), ...run(0)].map((one) => ({ ...one, program: [0x100073] }))).map((one) => one.count), [2]);
  assert.match(ProgramBuffer.runs([{ ...run(0)[0], program: [0x100073] }])[0].outcome, /did not look/);
});

test('what the debug module refused changes nothing', () => {
  const access = (register, write, data, op = 0) => ({ k: 'access', register, write, data: write ? data : 0, op: write ? 2 : 1, answer: { op, data }, from: 0, to: 0 });
  const items = [access('progbuf0', true, 0x100073), access('progbuf0', true, 0x100f, 3), access('command', true, 0x241000),
    access('data0', true, 5), access('data0', true, 6, 2), access('command', true, 0x23100a)];
  const steps = new Traffic().work.take(items);
  assert.deepEqual(items[2].program, [0x100073]);
  assert.equal(steps.at(-1).text, 'write register a0 = 0x5');
  // A status that did not arrive says nothing about how the program ended.
  assert.deepEqual(ProgramBuffer.runs([items[2], access('abstractcs', false, 0, 3), access('abstractcs', false, 0x300)]).map((one) => one.outcome), ['It stopped with an exception.']);
});

test('one TAP with the values of an ESP32-C6 reads like two TAPs', () => {
  const scan = (op, address, data) => ({ op, address, data });
  const scans = [scan(2, 23, 0x220c22), scan(1, 22, 0x10000302), scan(2, 47, 0x100073), scan(2, 4, 0x2800104c), scan(2, 23, 0x2307a1), scan(1, 22, 0x10000002),
    scan(1, 56, 0x20040404), scan(1, 17, 0x000c03a2), scan(0, 0, 0)];
  const read = (lead, width) => Object.assign(new Traffic({ lead }), { selected: 'dmi' }).take(batch(scans, { lead, width }));
  const [one, two] = [read(0, 41), read(1, 45)];
  assert.deepEqual(one.groups.map(({ text }) => text), ['read register vlenb', 'write register tdata1 = 0x2800104c', 'check the system bus', 'read hart state']);
  assert.deepEqual(one.groups.map(({ text }) => text), two.groups.map(({ text }) => text));
  assert.deepEqual(one.items.map(({ register, answer }) => [register, answer?.data]), two.items.map(({ register, answer }) => [register, answer?.data]));
  assert.equal(one.items.find(({ address }) => address === 47).register, 'progbuf15');
});

test('each hart has its own registers, and the steps name it', () => {
  const access = (register, write, data) => ({ k: 'access', register, write, data, op: write ? 2 : 1, answer: { op: 0, data }, from: 0, to: 0 });
  const [put, load] = [[access('data0', true, 0x40800000), access('command', true, 0x231008)], access('command', true, 0x240000)];
  const steps = (...items) => new Traffic().work.take([access('progbuf0', true, 0x42483), access('dmcontrol', true, 0x80000001), ...items]).map((one) => one.text);
  assert.deepEqual(steps(...put, access('dmcontrol', true, 0x80010001), access('dmstatus', false, 0), load, access('dmcontrol', true, 1), access('dmstatus', false, 0), load),
    ['request hart halt', 'write register s0 = 0x40800000', 'request hart 1 halt', 'read memory', 'select hart 0', 'read memory 0x40800000']);
  // The ESP32-S31 halts both cores with one write.
  assert.deepEqual(steps(access('hawindow', true, 3), access('dmcontrol', true, 0x84000001), access('dmcontrol', true, 0x80000001)).slice(1), ['write hawindow', 'request harts 0, 1 halt', 'request hart halt']);
  // OpenOCD counts the harts with a number that no hart has.
  assert.deepEqual(steps(access('dmcontrol', true, 0x03ffffc1), access('dmcontrol', false, 0x03ffffc1), access('dmcontrol', true, 1)).filter((text) => /select/.test(text)), []);
});

test('nothing from before a gap is used after it', () => {
  const access = (register, data, from) => ({ k: 'access', register, write: true, data, op: 2, answer: { op: 0, data }, from, to: from });
  const inside = new Traffic().work.take([access('data0', 5, 0), access('command', 0x23100a, 2)], [], [1]);
  assert.equal(inside.at(-1).text, 'write register a0');
  const { work } = new Traffic();
  work.take([access('data0', 5, 0)], [], [1]);
  assert.equal(work.take([access('command', 0x23100a, 0)]).at(-1).text, 'write register a0', 'a gap at the end counts too');
});

test('the system bus moves on by the size of its words', () => {
  const access = (register, write, data) => ({ k: 'access', register, write, data, op: write ? 2 : 1, answer: { op: 0, data }, from: 0, to: 0 });
  const words = [access('sbcs', true, 0x50000), access('sbaddress0', true, 0x1000), access('sbdata0', true, 1), access('sbdata0', true, 2)];
  const { work } = new Traffic();
  const [step] = work.take(words);
  assert.deepEqual([step.text, step.count, step.size, work.address], ['write memory 0x00001000 = 0x1', 2, 4, 0x1008]);
  assert.equal(new Traffic([]).work.take([access('sbcs', true, 0x20000), access('sbaddress0', true, 0x10), access('sbdata0', true, 7)])[0].size, 2);
});

test('the program buffer is only named where it is certain', () => {
  const known = new Map([[0xc2202473, 'csrr s0,vlenb'], [0x100073, 'ebreak'], [0x90024080, 'lw s0,0(s1); ebreak'], [0x42483, 'lw s1,0(s0)'], [0x440413, 'addi s0,s0,4']]);
  const texts = (...words) => ProgramBuffer.reached(words, known).map((one) => one.text);
  assert.deepEqual(texts(0x90024080, 0x42483), ['lw s0,0(s1); ebreak'], 'nothing after an ebreak is reached');
  assert.deepEqual(texts(0x24834080, 0x42483), [null, null], 'a long instruction crosses the two words');
  assert.deepEqual(texts(null, 0x42483), [null, null], 'the word before is not known');
  assert.deepEqual([[0xc2202473, 0x100073], [0x42483, 0x440413, 0x100073], [0x100073], [0x24834080], []].map((words) => ProgramBuffer.brief(words, known)), ['csrr s0,vlenb', 'lw s1,0(s0); …', 'ebreak', '', '']);
});

test('the signals say the same as the accesses, in every capture', () => {
  let known = 0;
  for (const file of fs.readdirSync(path.join(__dirname, 'esp', 'captures')).filter((one) => one.endsWith('.oujt'))) {
    let recording = null;
    try {
      recording = open(file.replace(/\.oujt$/, ''));
    } catch {
      continue; // Some are refused, and another test checks those.
    }
    known += checkSignals(recording);
  }
  assert.ok(known > 60, `${known} answers were compared`);
});

test('a bit leads to its byte, and the byte leads back', () => {
  const one = open('halt');
  const index = one.items.findIndex((item) => item.k === 'access' && item.write);
  const clocks = EspSignals.scan(one, index);
  const shift = clocks.filter((each) => each.state === 4);
  assert.equal(clocks.length, shift.length + 5, 'three clocks lead in and two lead out');
  const parts = Scans.parts(one.items[index]);
  assert.equal(parts.reduce((sum, part) => sum + part.size, 0), shift.length);
  const place = parts.find((part) => part.name === 'data').from + 31;
  assert.equal(shift[place].tdi, 1);
  assert.match(Scans.meaning(one.items, index, place, debugRegisters).sent, /bit 31 for dmcontrol, in the field haltreq/);
  const { clock, out, digit } = shift[place];
  assert.ok(EspSignals.clockOf(one.entries, out, digit >> 1) <= clock);
  assert.equal(EspSignals.scanAt(one, clock), index);
  const back = shift.find((each) => each.back !== null && each.bit % 8 === 0);
  assert.equal(EspSignals.clockOf(one.entries, back.back, back.bit / 8), back.clock);
});
