// Checks how an overwritten TCB is found and shown.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { damagedTasks, lostReturn, stacksOf, taskPlaces } = require('../server/tcb.js');
Object.assign(globalThis, { DebugWords: require('../web/debug-words.js'), ToolText: require('../web/tool-text.js') });
const Crash = require('../web/crash.js');

const base = 0x40801000;
const good = { task: base + 0x20, name: '<b>one</b>', top: 0x40802100, stack: 0x40802000, end: 0x40802400, lost: [] };
const symbol = (name, at, size) => ({ name, address: base + at, size, object: true });
const find = (task, symbols = [], text = '') => {
  const bytes = Buffer.alloc(0x100);
  bytes.write(text, 0x10, 'latin1');
  return damagedTasks([{ ...good, ...task }], [{ address: good.task, bytes: bytes.subarray(0x20, 0x80) }, { address: base, bytes }], symbols, new Set([good.task]));
};

test('only a TCB that cannot be right is damaged', () => {
  assert.deepEqual(find({}), []);
  assert.deepEqual(find({ top: good.stack - 64 }), [], 'a stack overflow is something else');
  assert.deepEqual(find({ task: base + 0x40, top: 1 }), [], 'a broken list leads to memory that is no task');
  assert.equal(find({ lost: [base + 0x30] }).length, 1);
  assert.equal(find({ top: 0 }).length, 1);
  assert.equal(find({ top: 0, stack: 0, end: 0 }).length, 1);
  assert.equal(find({ top: good.end + 4 }).length, 1);
});

test('a damaged TCB shows the text over it and the variable before it', () => {
  const symbols = [symbol('s_far', 0, 8), symbol('s_label', 0x10, 14), symbol('s_tcb', 0x20, 104)];
  const [one] = find({ top: 0x72657465 }, symbols, 'Basement water meter');
  assert.deepEqual([one.text, one.ahead, one.before], ['Basement water meter', 16, { name: 's_label', address: base + 0x10, inside: false }]);
  const [inside] = find({ top: 0 }, [...symbols, symbol('s_meter', 8, 200)]);
  assert.deepEqual([inside.text, inside.before.name, inside.before.inside], [null, 's_meter', true]);
  const page = Crash.draw({ from: 'file', tool: 'x', text: 'Crash: x', spoiled: [one, inside] });
  assert.match(page, /TCB of the task &#60;b&#62;one.*0x72657465.*Basement water meter.*16 bytes before it.*Primary suspect.*s_label.*just before/s);
  assert.doesNotMatch(page, /<b>one/);
});

test('the stack of a task says how much of it was never used', () => {
  const bytes = Buffer.alloc(0x100, 0xa5);
  bytes[0x2f] = 0;
  bytes[0x30] = 0;
  const all = [['wide', 0, 0x100], ['full', 0x30, 0x60], ['away', 0x80, 0x200], ['wrong', 0x80, 0x40]].map(([name, from, to]) => ({ name, stack: base + from, end: base + to }));
  const stacks = stacksOf(all, [{ address: base, bytes }]);
  assert.deepEqual(stacks, [{ task: 'full', size: 0x30, left: 0 }, { task: 'wide', size: 0x100, left: 0x2f }]);
  const draw = (text, more) => Crash.draw({ from: 'file', tool: 'x', text, tasks: [{ name: 'main', crashed: true, frames: Array(12).fill({ name: '<b>dig</b>' }) }], ...more });
  const page = draw('Crash: Stack protection fault', { stacks });
  assert.match(page, /stack of full, wide is almost.*&#60;b&#62;dig.*is 12 times in the calls of main.*minimum free 0 of 48 bytes.*width:100\.0%/s);
  assert.match(draw('Crash: Stack protection fault'), /calls itself/, 'the usual core dump has the calls');
  assert.doesNotMatch(draw('Crash: Load access fault'), /calls itself/);
});

test('the search watches the stack pointer in a TCB, or the link that does not lead back', () => {
  assert.deepEqual(taskPlaces(find({ top: 0 })), [{ kind: 'task', task: good.task, at: good.task, least: good.stack - 0x400, highest: good.end }]);
  assert.deepEqual(taskPlaces(find({ lost: [base + 0x30] })), [{ kind: 'task', task: good.task, at: base + 0x30, owner: good.task }]);
});

test('a return address was overwritten if the task came from there to a place without code', () => {
  const bytes = Buffer.alloc(0x40);
  bytes.writeUInt32LE(0x55555555, 0x1c);
  const look = (pc, ra, name = null) => lostReturn({ name: '<b>one</b>', registers: [['PC', pc], ['RA', ra], ['SP', base + 0x20]].map(([one, value]) => ({ name: one, value })), frames: [{ name }] }, [{ address: base, bytes }]);
  const smashed = look(0x55555554, 0x55555555);
  assert.deepEqual(smashed, { task: '<b>one</b>', at: base + 0x1c, value: 0x55555555 });
  assert.equal(look(0x55555554, 0x42000001), null, 'a call through a wrong pointer');
  assert.equal(look(0x42000000, 0x42000001), null, 'another word is on the stack');
  assert.equal(look(0x55555554, 0x55555555, 'work'), null, 'there is code');
  const page = (by, live) => Crash.draw({ from: 'file', tool: 'x', text: 'Crash: x', smashed, spoiled: find({ top: 0 }), by }, live);
  assert.match(page(null, 'board'), /data-writer="task"[^>]*>Connect a board.*return address on the stack of the task &#60;b&#62;one.*0x55555555.*data-writer="return"[^>]*>Connect a board/s);
  const found = page({ of: 'return', calls: ['memcpy() at components/esp_libc/a.c:1', 'copy() at components/freertos/queue.c:2', 'read() at main/a.c:3'], source: null, task: 'one', core: 0 }, true);
  assert.match(found, /data-writer="task".*Written by read\(\) at main\/a\.c:3/s, 'the answer stands at its own question');
  assert.doesNotMatch(found, /data-writer="return"/);
  const [one] = find({ top: 0 });
  const both = Crash.draw({ from: 'file', tool: 'x', text: 'Crash: x', spoiled: [one, { ...one, at: 8, task: 'two' }], by: [{ of: 'heap', calls: [] }, { of: 'task', tcb: 8, calls: ['read() at main/a.c:3'], source: null }] }, true);
  assert.match(both, new RegExp(`data-writer="task" data-at="${one.at}".*task two is damaged.*>Confirmed</span> Written by read`, 's'), 'the writer stands at its own task');
  assert.equal(both.match(/Written by/g).length, 1);
});
