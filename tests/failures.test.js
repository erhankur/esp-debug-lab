// Checks which failed step of a recording is taken for the reason. The scans are made here, in
// the order that OpenOCD had on an ESP32-C5.
'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');

const EspTree = require('../web/esp-tree.js');
const Failures = require('../web/failures.js');
const { Traffic } = require('../web/esp-traffic.js');
const { batch, readMemory, readRegister } = require('./esp/adapter.js');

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

test('a transfer that was taken in two calls did not fail', () => {
  const part = (offset, done, size, more) => ({ way: 'out', result: 0, queue: 12, offset, done, size, ...more });
  assert.equal(EspTree.resumed([part(0, 10, 18), part(10, 8, 8)], 0), true);
  assert.equal(EspTree.resumed([part(0, 10, 18), part(10, 4, 8), part(14, 4, 4)], 0), true);
  assert.equal(EspTree.resumed([part(0, 10, 18), part(10, 4, 8)], 0), false);
  assert.equal(EspTree.resumed([part(0, 10, 18), part(10, 8, 8, { result: -7 })], 0), false);
  assert.equal(EspTree.resumed([part(0, 10, 18), { way: 'break' }, part(10, 8, 8)], 0), false);
  assert.equal(EspTree.resumed([{ way: 'out', done: 1, size: 2 }], 0), false);
});
