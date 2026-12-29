// Checks which failed step of a recording is taken for the reason. The scans are made here, in
// the order that OpenOCD had on an ESP32-C5.
'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');

const EspTree = require('../web/esp-tree.js');
const Failures = require('../web/failures.js');
const { Traffic } = require('../web/esp-traffic.js');
const { batch, clearError, readMemory, readRegister } = require('./esp/adapter.js');

const record = (scans, more) => ({ ...Object.assign(new Traffic({ lead: 1 }), { selected: 'dmi' }).take(batch(scans.flat())), kind: 'timing', failed: false, ...more });
const look = (scans, more) => {
  const recording = record(scans, more);
  const { steps, first, ended } = Failures.find(recording);
  return { ended, first: first === null ? null : recording.groups[first].text, steps: [...steps].map(([number, { short }]) => `${recording.groups[number].text}, ${short}`) };
};
const probe = readRegister(0xc22, 3);

test('what a chip does not have is no fault if the command worked', () => {
  assert.deepEqual(look([readRegister(0x1008, 2), readRegister(0x301), probe, readRegister(0x7b0)]), {
    ended: 'worked', first: null, steps: ['read register s0, not supported', 'read register CSR 0xc22, exception'],
  });
});

test('the step that made a command fail is found behind the harmless ones', () => {
  const found = look([probe, readMemory(0x40800000), readMemory(0, 3), readRegister(0x1008)], { failed: true });
  assert.equal(found.first, 'read memory 0x00000000');
  assert.equal(found.steps.length, 2);
  // Of several attempts at one thing, the first one is the place to look.
  const recording = record([readMemory(0, 3), readMemory(0, 5)], { failed: true });
  const { steps, first } = Failures.find(recording);
  assert.equal(first, [...steps.keys()][0]);
  assert.match(steps.get(first).why, /cannot read this address/);
});

test('nothing is blamed if the same thing worked later or OpenOCD went on', () => {
  assert.equal(look([readMemory(0x40800000, 1), readMemory(0x40800000)], { failed: true }).first, null);
  assert.equal(look([probe, readMemory(0x40800000)], { failed: true }).first, null);
  assert.deepEqual(look([readMemory(0x40800000)], { failed: true }), { ended: 'failed', first: null, steps: [] });
  assert.equal(look([], { failed: true }).first, null);
});

test('a file does not say how it ended, so only its last step can be the reason', () => {
  assert.deepEqual([look([probe, readRegister(0x7b0)], { kind: 'capture' }).first, look([readRegister(0x7b0), readMemory(0, 3)], { kind: 'capture' }).first], [null, 'read memory 0x00000000']);
});

test('a step that the cable did not carry says so', () => {
  const recording = record([readMemory(0)], { failed: true });
  const last = recording.groups.length - 1;
  const { steps, first } = Failures.find({ ...recording, trouble: new Map([[last, 1]]) });
  assert.deepEqual([first, steps.get(last).short, steps.get(last).usb], [last, '1 USB transfer failed', true]);
});

test('a system bus that was still busy is a failed step', () => {
  const access = (op, address, data) => ({ op, address, data });
  const { steps, first } = look([[access(2, 56, 2 << 17), access(2, 57, 0x4000), access(2, 60, 5), access(1, 56, 0x00400000), access(0, 0, 0)]], { failed: true });
  assert.equal(steps.length, 1);
  assert.match(steps[0], /too fast/);
  assert.notEqual(first, null);
});

test('a busy answer does not hide the failure that came after it', () => {
  const recording = record([readMemory(0, 1), readMemory(0, 3)], { failed: true });
  const { steps, first } = Failures.find(recording);
  assert.equal(steps.get(first).short, 'exception');
});

// The accesses that show or clear an error, in their order.
const marked = (scans, more) => {
  const recording = record(scans, more);
  const { marks, steps, first } = Failures.find(recording);
  return { recording, step: steps.get(first), marks: [...marks].map(([index, { errors, clears }]) => [recording.items[index].register, clears ? 'clears' : errors.map((one) => `${one.label}, ${one.short}`).join(' and ')]) };
};

test('each error of a command is named at the access that shows it', () => {
  const names = ['busy', 'not supported', 'exception', 'wrong state', 'bus error', 'failed', 'failed'];
  for (const [at, name] of names.entries()) {
    const { recording, step, marks } = marked([readMemory(0, at + 1)], { failed: true });
    assert.deepEqual(marks, [['abstractcs', `cmderr ${at + 1}, ${name}`]]);
    assert.equal(recording.items[step.proof].answer.data, (0x02000001 | (at + 1) << 8) >>> 0);
  }
});

test('the proof is the error that made the step fail, and not a busy answer before it', () => {
  const busy = { op: 1, address: 22, data: 0x02000101 };
  const [address, rest] = [readMemory(0, 3).slice(0, 3), readMemory(0, 3).slice(3)];
  const { recording, step, marks } = marked([address, rest.slice(0, 3), [busy], rest.slice(3)], { failed: true });
  assert.deepEqual(marks.map(([, text]) => text), ['cmderr 1, busy', 'cmderr 3, exception']);
  assert.equal(recording.items[step.proof].answer.data, 0x02000301);
});

test('both errors of the system bus are named', () => {
  const bus = (data) => marked([[[2, 56, 2 << 17], [2, 57, 0x4000], [2, 60, 5], [1, 56, data], [0, 0, 0]].map(([op, address, value]) => ({ op, address, data: value }))], { failed: true });
  assert.deepEqual(['timeout', 'bad address', 'wrong alignment', 'wrong size'].map((_, at) => bus(at + 1 << 12).marks[0][1]), ['sberror 1, timeout', 'sberror 2, bad address', 'sberror 3, wrong alignment', 'sberror 4, wrong size']);
  assert.deepEqual(bus(0x00402000).marks, [['sbcs', 'sberror 2, bad address and sbbusyerror, too fast']]);
  assert.deepEqual(bus(0x00400000).marks, [['sbcs', 'sbbusyerror, too fast']]);
  assert.equal(bus(0).marks.length, 0);
});

test('a write clears an error only if one was read before it and all its bits are covered', () => {
  const clear = (data) => clearError.map((one, at) => (at === 0 ? { ...one, data } : one));
  const names = (...scans) => marked(scans).marks.map(([, text]) => text);
  assert.deepEqual(names(readMemory(0, 3), clearError), ['cmderr 3, exception', 'clears']);
  assert.deepEqual(names(readMemory(0, 3), clearError, clearError), ['cmderr 3, exception', 'clears']);
  assert.deepEqual(names(readMemory(0), clearError), []);
  assert.deepEqual(names(readMemory(0, 3), clear(0x400)), ['cmderr 3, exception']);
});

test('an answer that was not fetched, was refused or was busy shows and clears nothing', () => {
  const recording = record([readMemory(0, 3), clearError], { failed: true });
  const { steps, first, marks } = Failures.find(recording);
  const at = [steps.get(first).proof, [...marks.keys()][1]];
  const change = (index, answer) => [...Failures.find({ ...recording, items: recording.items.map((one, place) => (place === index ? { ...one, answer } : one)) }).marks.keys()];
  for (const op of [2, 3]) assert.deepEqual([change(at[0], { op, data: 0x02000301 }), change(at[1], { op, data: 0 })], [[], [at[0]]]);
  assert.deepEqual(change(at[0], undefined), []);
});

test('a failed step in a command that worked has its proof, but is not the one to look at', () => {
  const recording = record([probe, readRegister(0x7b0)]);
  const { steps, first } = Failures.find(recording);
  assert.equal(first, null);
  assert.deepEqual([...steps.values()].map((one) => recording.items[one.proof].answer.data), [0x02000301]);
});

test('a transfer that was taken in two calls did not fail', () => {
  const part = (offset, done, size, more) => ({ way: 'out', result: 0, queue: 12, offset, done, size, ...more });
  assert.equal(EspTree.resumed([part(0, 10, 18), part(10, 8, 8)], 0), true);
  assert.equal(EspTree.resumed([part(0, 10, 18), part(10, 4, 8), part(14, 4, 4)], 0), true);
  assert.equal(EspTree.resumed([part(0, 10, 18), part(10, 4, 8)], 0), false);
  assert.equal(EspTree.resumed([part(0, 10, 18), part(10, 8, 8, { result: -7 })], 0), false);
  assert.equal(EspTree.resumed([part(0, 10, 18), { way: 'break' }, part(10, 8, 8)], 0), false);
  assert.equal(EspTree.resumed([{ way: 'out', done: 1, size: 2 }], 0), false);
});
