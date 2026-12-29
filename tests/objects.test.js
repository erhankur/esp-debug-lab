// Checks how the queues, mutexes and the like of FreeRTOS are found and shown.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readObjects } = require('../server/objects.js');
Object.assign(globalThis, { DebugWords: require('../web/debug-words.js'), ToolText: require('../web/tool-text.js') });
const Crash = require('../web/crash.js');

const base = 0x40801000;
const layout = { queue: { send: 16, receive: 36, count: 56, length: 60, size: 64, type: 80, lock: 84 }, events: { list: 4, fixed: 28, lock: 32 } };
const task = (index, name) => ({ task: base + 0x800 + 0x40 * index, name, stack: base + 0xf00, end: base + 0x1000 });
const tasks = [task(0, '<b>one</b>'), task(1, 'two')];
const report = { tasks: [{ task: tasks[0].task, frames: [{ name: 'vTaskDelay', file: 'components/freertos/tasks.c', line: 1 }, { name: 'work', file: 'main/a.c', line: 7 }] }], functions: [] };

function made(build) {
  const ram = Buffer.alloc(0x1000);
  const put = (at, ...values) => values.forEach((value, index) => ram.writeUInt32LE(value >>> 0, at - base + 4 * index));
  // A list with the event items of these tasks.
  const list = (at, ...waits) => {
    const end = at + 8;
    const items = waits.map(({ of }) => of.task + 24);
    const [next, before] = [[...items, end], [end, ...items]];
    put(at, waits.length, end, 0xffffffff, next[0], before.at(-1));
    waits.forEach(({ of, value = 5 }, index) => put(items[index], value, next[index + 1], before[index], of.task, at));
  };
  const queue = (at, { head, count, length, size, u = [0, 0], type = 0, send = [], receive = [] }) => {
    put(at, head, head, ...u);
    list(at + 16, ...send);
    list(at + 36, ...receive);
    put(at + 56, count, length, size, 0, 0, 0, type, 0xb33fffff, 0);
  };
  build({ put, list, queue, ram });
  const symbols = [['s_queue', 0xc00, 4], ['s_bits', 0x300, 40], ['pxReadyTasksLists', 0x600, 40]].map(([name, at, size]) => ({ name, address: base + at, size, object: true }));
  return (free, fields = layout, size = ram.length) => readObjects(tasks, [{ address: base, bytes: ram.subarray(0, size) }], symbols, fields, report, free);
}

test('a queue has its items in their order, also behind its end, and the tasks that wait', () => {
  const at = base + 0x100;
  const items = at + 0x60;
  const read = made(({ put, queue }) => {
    queue(at, { head: items, count: 3, length: 3, size: 4, u: [items + 12, items + 4], send: [{ of: tasks[1] }, { of: tasks[0] }] });
    put(items, 0x11, 0x22, 0x3c623e);
    put(base + 0xc00, at);
  });
  const [one, ...others] = read();
  assert.equal(others.length, 0);
  assert.deepEqual([one.kind, one.name, one.count, one.items], ['queue', 's_queue', 3, ['3e623c00', '11000000', '22000000']]);
  assert.deepEqual(one.senders.map((each) => [each.task, each.name, each.look]), [['two', null, null], ['<b>one</b>', 'work', [0, 1]]]);
  assert.deepEqual(read([{ address: at, size: 0x80 }]), [], 'a queue that was deleted');
  const page = Crash.draw({ from: 'file', tool: 'x', text: 'Crash: x', objects: [one] });
  assert.match(page, /s_queue.*Queue, full, 3 of 3 items.*two<\/span> waits for a free place.*data-look="0,1">&#60;b&#62;one.*work\(\).*a\.c:7.*3e 62 3c 00<\/code> <code class="text">&#62;b&#60;\./s);
  assert.doesNotMatch(page, /<b>one/);
});

test('what is not in the dump leads to no wrong object', () => {
  const [at, items] = [base + 0x100, base + 0xe00];
  const queued = made(({ put, queue }) => {
    queue(at, { head: items, count: 2, length: 2, size: 4, u: [items + 8, items + 4] });
    put(items, 0x11, 0x22);
  });
  assert.deepEqual([undefined, items - base, items - base + 4].map((size) => queued([], layout, size)[0].items.length), [2, 0, 1]);
  const plain = { ...layout, queue: { ...layout.queue, type: null } };
  const mutex = (receive) => made(({ queue }) => queue(at, { head: 0, count: 0, length: 1, size: 0, u: [tasks[1].task, 1], receive }))([], plain, 0x800);
  assert.deepEqual(mutex().map((one) => [one.kind, one.recursive]), [['mutex', true]]);
  assert.deepEqual(mutex([{ of: tasks[0] }]), [], 'the TCB of the waiting task is missing');
});

test('mutexes, semaphores, event groups and held spinlocks are told apart', () => {
  const [mutex, semaphore, bits] = [0x100, 0x180, 0x300].map((one) => base + one);
  const objects = made(({ put, list, queue }) => {
    queue(mutex, { head: 0, count: 0, length: 1, size: 0, u: [tasks[1].task, 2], type: 4 });
    put(mutex + 84, 0xabab, 1);
    queue(semaphore, { head: semaphore, count: 2, length: 5, size: 0, type: 2 });
    put(bits, 0b1001);
    list(bits + 4, { of: tasks[0], value: 0x04000003 });
    list(base + 0x600);
    list(base + 0x614);
    queue(base + 0x400, { head: 0x1234, count: 1, length: 4, size: 4 }); // Its items lie nowhere.
    put(base + 0xf80, 0xcdcd, 1); // Only what a function had on its stack.
  })();
  assert.deepEqual(objects.map(({ kind, at }) => [kind, at]), [['mutex', mutex], ['semaphore', semaphore], ['events', bits], ['spinlock', mutex]]);
  assert.deepEqual([objects[0].holder.task, objects[0].recursive, objects[0].times, objects[3].core], ['two', true, 2, 1]);
  assert.deepEqual([objects[2].name, objects[2].bits, objects[2].receivers[0].bits, objects[2].receivers[0].all], ['s_bits', 9, 3, true]);
  const page = Crash.draw({ from: 'halt', tool: 'x', left: 0, objects });
  assert.match(page, /Event group, bits set 0, 3.*all of the bits 0, 1 in .*work.*\. Still missing 1.*Recursive mutex, held 2 times.*two<\/span> holds it.*Spinlock, held by core 1.*1 more that no task waits for or holds.*count 2 of 5/s);
  assert.equal(Crash.draw({ from: 'halt', tool: 'x', left: 0 }).includes('Queues'), false);
});
