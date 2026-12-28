// Checks how two runs are put side by side, with scans made in the order of OpenOCD.
'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');

const Compare = require('../web/compare.js');
const Failures = require('../web/failures.js');
const { Traffic } = require('../web/esp-traffic.js');
const { batch, readMemory, readRegister, search } = require('./esp/adapter.js');

const record = (...scans) => {
  const recording = { ...Object.assign(new Traffic({ lead: 1 }), { selected: 'dmi' }).take(batch(scans.flat())), kind: 'timing', failed: false };
  return { ...recording, failures: Failures.find(recording) };
};
// Each row as the two texts and the reason.
const rows = (one, other) => {
  const { rows: all, first } = Compare.runs(one, other);
  const text = ({ groups }, number) => (number === null ? null : groups[number].text);
  return { all: all.map(({ a, b, reason }) => [text(one, a), text(other, b), reason]), first };
};
const [misa, dcsr] = [readRegister(0x301), readRegister(0x7b0)];

test('a run is equal to itself', () => {
  const run = record(misa, readMemory(0x40800000), dcsr);
  const { all, first } = rows(run, run);
  assert.equal(first, null);
  assert.ok(all.length >= 3 && all.every(([one, other, reason]) => one === other && reason === null));
});

test('a step that only one run has does not move the others', () => {
  const [long, short] = [record(misa, readMemory(0x40800000), dcsr), record(misa, dcsr)];
  assert.deepEqual(rows(long, short), { all: [['read register misa', 'read register misa', null], ['read memory 0x40800000', null, 'only'], ['read register dcsr', 'read register dcsr', null]], first: 1 });
  assert.deepEqual(rows(short, long).all[1], [null, 'read memory 0x40800000', 'only']);
  assert.deepEqual(rows(record(), short).all.map(([, , reason]) => reason), ['only', 'only']);
});

test('the same attempt at another address stands beside it', () => {
  const { all, first } = rows(record(misa, readMemory(0x40800000)), record(misa, readMemory(0, 3)));
  assert.deepEqual([all[1], first], [['read memory 0x40800000', 'read memory 0x00000000', 'other'], 1]);
});

test('a step that failed in one run is a difference, and one that failed in both is none', () => {
  const probe = readRegister(0xc22, 3);
  assert.equal(rows(record(probe, dcsr), record(probe, dcsr)).first, null);
  assert.deepEqual(rows(record(probe, dcsr), record(probe, readRegister(0x7b0, 4))), { all: [['read register CSR 0xc22', 'read register CSR 0xc22', null], ['read register dcsr', 'read register dcsr', 'result']], first: 1 });
});

test('another value is named, but a real difference after it comes first', () => {
  const write = (value) => [{ op: 2, data: value, address: 4 }, { op: 2, data: 0x00231008, address: 23 }, { op: 1, data: 0x02000001, address: 22 }, { op: 0, data: 0, address: 0 }];
  assert.deepEqual([rows(record(write(1), dcsr), record(write(2), dcsr)).all[0][2], rows(record(write(1), dcsr), record(write(2), dcsr)).first], ['value', 0]);
  assert.equal(rows(record(write(1), dcsr), record(write(2), dcsr, misa)).first, 2);
});

test('asking again until the chip is ready is no real difference', () => {
  const one = record(misa, dcsr);
  const again = record(misa, dcsr, dcsr, dcsr);
  assert.deepEqual([rows(one, again).all.map(([, , reason]) => reason), rows(one, again).first], [[null, null, 'again', 'again'], null]);
});

test('a hart that did not halt is a difference', () => {
  const ask = (data) => ({ groups: [{ kind: 'control', text: 'ask the hart to halt', items: [0], from: 0 }], entries: [], items: [{ k: 'access', register: 'dmstatus', write: false, answer: { op: 0, data } }] });
  assert.deepEqual(Compare.runs(ask(0x300), ask(0xc00)).rows, [{ a: 0, b: 0, reason: 'state' }]);
  assert.equal(Compare.runs(ask(0x300), ask(0x4303a2)).first, null);
});

test('marks keep the parts of two files together', () => {
  const step = (text, from) => ({ kind: 'look', text, items: [], from });
  const file = (...list) => ({ items: [], entries: list.map((text) => (text.startsWith('mark') ? { way: 'mark', text } : { way: 'out' })), groups: list.flatMap((text, index) => (text.startsWith('mark') ? [] : [step(text, index)])) });
  const { rows: all } = Compare.runs(file('x', 'mark 1', 'y'), file('mark 1', 'x', 'y'));
  assert.deepEqual(all, [{ a: 0, b: null, reason: 'only' }, { a: null, b: 0, reason: 'only' }, { a: 1, b: 1, reason: null }]);
});

test('very long runs are compared only at their beginning', () => {
  const run = (name) => ({ items: [], entries: [], groups: Array.from({ length: 3500 }, (_, index) => ({ kind: 'look', text: `${name} ${index}`, items: [], from: index })) });
  const { cut, first } = Compare.runs(run('one'), run('other'));
  assert.deepEqual([cut, first], [true, 0]);
});

const access = (op, address, data = 0) => ({ op, address, data });
const writeS0 = (value) => [access(2, 4, value), access(2, 23, 0x00231008), access(1, 22, 0x02000001), access(0, 0)];
// One write by way of the system bus, and what sbcs says after it.
const busWrite = (size, status) => [access(2, 56, size << 17), access(2, 57, 0x4000), access(2, 60, 5), access(1, 56, status), access(0, 0)];

test('another write is never the same thing asked again', () => {
  const { all, first } = rows(record(writeS0(1)), record(writeS0(1), writeS0(2)));
  assert.deepEqual([all.at(-1)[2], first], ['only', 1]);
});

test('an access of another size is a difference', () => {
  assert.ok(rows(record(busWrite(0, 0)), record(busWrite(2, 0))).all.some(([, , reason]) => reason === 'size'));
  assert.notEqual(rows(record(busWrite(0, 0)), record(busWrite(2, 0))).first, null);
  assert.equal(rows(record(busWrite(2, 0)), record(busWrite(2, 0))).first, null);
});

test('two different errors of the system bus are a difference', () => {
  const { all, first } = rows(record(busWrite(2, 1 << 12)), record(busWrite(2, 2 << 12)));
  assert.equal(all[first][2], 'result');
});

test('an answer that is missing on one side is a difference', () => {
  const [whole, short] = [record(dcsr), record(dcsr)];
  for (const item of short.items) if (item.k === 'access') item.answer = null;
  assert.equal(rows(whole, short).all[0][2], 'result');
  assert.equal(rows(short, short).first, null);
});

test('other chips on the wire are a difference', () => {
  const run = (code) => {
    const recording = { ...new Traffic().take(search([code, code])), kind: 'timing', failed: false };
    return { ...recording, failures: Failures.find(recording) };
  };
  assert.equal(rows(run(0x00017c25), run(0x00017c25)).first, null);
  assert.notEqual(rows(run(0x00017c25), run(0x12345679)).first, null);
});
