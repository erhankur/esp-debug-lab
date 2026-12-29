// Checks how an overwritten TCB is found and shown.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { damagedTasks, stacksOf } = require('../server/tcb.js');
Object.assign(globalThis, { DebugWords: require('../web/debug-words.js'), ToolText: require('../web/tool-text.js') });
const Crash = require('../web/crash.js');

const base = 0x40801000;
const good = { task: base + 0x20, name: '<b>one</b>', top: 0x40802100, stack: 0x40802000, end: 0x40802400, owned: true };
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
  assert.equal(find({ owned: false }).length, 1);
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
  assert.match(page, /TCB of the task &#60;b&#62;one.*0x72657465.*Basement water meter.*16 bytes before it.*Look here first.*s_label.*just before/s);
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
  assert.match(page, /stack of full, wide is almost.*&#60;b&#62;dig.*is 12 times in the calls of main.*0 of 48 bytes left.*width:100\.0%/s);
  assert.match(draw('Crash: Stack protection fault'), /calls itself/, 'the usual core dump has the calls');
  assert.doesNotMatch(draw('Crash: Load access fault'), /calls itself/);
});
