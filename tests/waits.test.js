// Checks how tasks that wait for each other are found and shown.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { circlesOf, readWaits } = require('../server/waits.js');
Object.assign(globalThis, { DebugWords: require('../web/debug-words.js'), ToolText: require('../web/tool-text.js') });
const Crash = require('../web/crash.js');

const task = (number, holder, more) => ({ task: number, name: `t${number}`, ...(holder && { mutex: 0x100 * holder, holder, forever: true }), ...more });

test('only tasks that wait in a circle are a deadlock', () => {
  const circles = (...tasks) => circlesOf(tasks).map((all) => all.map((one) => one.task));
  assert.deepEqual(circles(task(1, 2), task(2, 1)), [[1, 2]]);
  assert.deepEqual(circles(task(1, 2), task(2, 3), task(3)), [], 'the last one can go on');
  assert.deepEqual(circles(task(9, 1), task(1, 2), task(2, 3), task(3, 1), task(4, 4)), [[1, 2, 3], [4]], 'the one that waits outside is not in it');
  assert.deepEqual(circles(task(1, 7)), [], 'the holder is not known');
});

test('a deadlock has the names of its mutexes and the lines of the calls', () => {
  const ram = Buffer.alloc(32);
  [0x200, 0, 0x200, 0, 0x100].forEach((value, at) => ram.writeUInt32LE(value, 4 * at));
  const symbols = [['s_large', 0x40801004, 12], ['s_lock', 0x40801000, 4], ['s_static', 0x100, 80], ['s_last', 0x40801010, 4]].map(([name, address, size]) => ({ name, address, size, object: true }));
  const frames = [{ file: 'components/freertos/queue.c', name: 'take', line: 1 }, { file: 'main/a.c', name: '<b>work</b>', line: 8, code: 4, at: 6 }];
  const report = { tasks: [{ task: 5, frames: [] }, { task: 1, frames }], functions: [{ address: 4, code: [{ address: 6, file: 'main/a.h', line: 7 }] }] };
  const [circle] = readWaits([task(1, 2), task(2, 1, { forever: false })], [{ address: 0x40801000, bytes: ram }], symbols, report);
  assert.deepEqual(circle.steps, [
    { task: 't1', mutex: 's_lock', at: 0x200, name: '<b>work</b>', file: 'main/a.h', line: 7, look: [1, 1] },
    { task: 't2', mutex: 's_static', at: 0x100, name: null, file: null, line: null, look: null }]);
  const draw = (waits, text = 'Crash: Task watchdog') => Crash.draw({ from: 'file', tool: 'x', text, waits });
  assert.match(draw([circle]), />Likely<.*Deadlock\. The tasks t1 and t2 wait.*timeout.*t1 waits for <code>s_lock<\/code>, which t2 holds.*&#60;b&#62;work.*a\.h:7/s);
  assert.match(draw([{ ends: false, steps: [circle.steps[0]] }]), />Confirmed<.*Deadlock\. The task t1 waits for itself.*interrupt takes a mutex/s);
  assert.doesNotMatch(draw([circle]), /cannot show tasks/);
  assert.match(draw(), /cannot show tasks that wait/);
  assert.doesNotMatch(draw(undefined, 'Crash: Load access fault'), /cannot show tasks/);
});
