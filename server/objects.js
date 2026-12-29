// Finds the queues, semaphores, mutexes and event groups of FreeRTOS in the RAM of an app, and the spinlocks
// that a core holds. FreeRTOS has no list of them, but each has lists of waiting tasks, and the end of such
// a list looks like nothing else.
'use strict';
const { nameOf, placeOf } = require('./waits.js');

const most = 200;
const itemsShown = 8;
const bytesShown = 32;
const owners = new Map([[0xcdcd, 0], [0xabab, 1]]); // What a spinlock has in it when this core holds it.
const kernel = /^(pxReadyTasksLists|x(Delayed|Suspended)TaskList\d?|xPendingReadyList|xTasksWaitingTermination|xActiveTimerList\d)$/;
const flags = { any: 0xffffff, all: 1 << 26 };

// `layout` says where the fields are, which depends on the settings of the app. `free` are the free blocks
// of the heap, since an object that was deleted can still look whole there.
function readObjects(tasks, pieces, symbols, layout, report, free = []) {
  if (!layout) return [];
  const bytesAt = (at, size) => {
    const piece = pieces.filter(({ address, bytes }) => at >= address && at + size <= address + bytes.length).sort((one, other) => other.bytes.length - one.bytes.length)[0];
    return piece?.bytes.subarray(at - piece.address, at - piece.address + size);
  };
  const word = (at) => (at % 4 === 0 ? bytesAt(at, 4)?.readUInt32LE() : undefined);
  const known = new Map(tasks.map((one) => [one.task, one]));
  const within = (all, at) => all.some(({ address, size }) => at >= address && at < address + size);

  // The items of a list, or null if it is none. The end of a list has the largest value.
  const listAt = (list) => {
    const [count, end] = [word(list), list + 8];
    if (count === undefined || count > 100 || word(end) !== 0xffffffff) return null;
    const items = [];
    let [at, before] = [word(end + 4), end];
    for (; at !== end; [at, before] = [word(at + 4), at]) {
      if (items.length === count || !at || word(at + 8) !== before || word(at + 16) !== list) return null;
      items.push({ value: word(at), task: word(at + 12) });
    }
    return items.length === count && word(end + 8) === before ? items : null;
  };
  const waiting = (items, more = () => ({})) => items.map((one) => {
    const task = known.get(one.task);
    return { task: task?.name ?? null, forever: task?.forever ?? null, ...placeOf(one.task, report), ...more(one) };
  });

  const queueAt = (at) => {
    const { send, receive, lock, type } = layout.queue;
    const [head, write, first, second, count, length, size] = [0, 4, 8, 12, layout.queue.count, layout.queue.length, layout.queue.size].map((field) => word(at + field));
    const [senders, receivers] = [listAt(at + send), listAt(at + receive)];
    if (!senders || !receivers || !length || count > length) return null;
    const one = { at, count, length, senders: waiting(senders), receivers: waiting(receivers), lock: at + lock };
    if (size === 0) {
      if (head === at) return { ...one, kind: 'semaphore' };
      if (head !== 0 || length !== 1) return null;
      return { ...one, kind: 'mutex', recursive: type === null ? second > 0 : bytesAt(at + type, 1)?.[0] === 4, times: second, holder: count ? null : { task: known.get(first)?.name ?? null, ...placeOf(first, report) } };
    }
    // `first` is the end of the items, and `second` the one that was read last.
    if (first !== head + length * size || write < head || write >= first || second < head || second >= first) return null;
    const items = [];
    while (items.length < Math.min(count, itemsShown)) {
      const bytes = bytesAt(head + (second - head + (items.length + 1) * size) % (length * size), Math.min(size, bytesShown));
      if (!bytes) break;
      items.push(bytes.toString('hex'));
    }
    return { ...one, kind: 'queue', size, items };
  };
  const eventsAt = (at) => {
    const bits = word(at);
    const items = listAt(at + layout.events.list);
    // Right behind the first list of a queue is its second one.
    if (!items || word(at + layout.events.list + 28) === 0xffffffff || bits === undefined || bits > flags.any || bytesAt(at + layout.events.fixed, 1)?.[0] > 1) return null;
    return { at, kind: 'events', bits, senders: [], receivers: waiting(items, ({ value }) => ({ bits: value & flags.any, all: Boolean(value & flags.all) })), lock: at + layout.events.lock };
  };

  const [ends, held] = [new Set(), new Map()];
  for (const { address, bytes } of pieces) {
    for (let at = address + (-address & 3); at + 8 <= address + bytes.length; at += 4) {
      const value = bytes.readUInt32LE(at - address);
      if (value === 0xffffffff) ends.add(at - 8);
      else if (owners.has(value) && bytes.readUInt32LE(at - address + 4) - 1 >>> 0 < 255) held.set(at, owners.get(value));
    }
  }
  const lists = [...ends].filter((at) => listAt(at) && !within(free, at) && !kernel.test(symbols.find((one) => at >= one.address && at < one.address + one.size)?.name)).sort((one, other) => one - other);
  const queues = layout.queue ? lists.map((at) => queueAt(at - layout.queue.send)).filter(Boolean) : [];
  const inQueue = new Set(queues.flatMap(({ at }) => [at + layout.queue.send, at + layout.queue.receive]));
  const events = layout.events ? lists.filter((at) => !inQueue.has(at)).map((at) => eventsAt(at - layout.events.list)).filter(Boolean) : [];
  // The same words on a stack are what a function had in its registers.
  const stacks = [...tasks.map(({ stack, end }) => ({ address: stack, size: end - stack })), ...symbols.filter((one) => one.name === 'xIsrStack')];
  const spinlocks = [...held].filter(([at]) => !within(stacks, at) && !within(free, at)).map(([at, core]) => {
    const owner = [...queues, ...events].find((one) => one.lock === at);
    return { at: owner?.at ?? at, kind: 'spinlock', core, senders: [], receivers: [] };
  });
  return [...queues, ...events, ...spinlocks].slice(0, most).map(({ lock, ...one }) => ({ ...one, name: nameOf(one.at, pieces, symbols) }));
}

module.exports = { readObjects };
