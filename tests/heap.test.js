// Checks how the heaps of a halted app are read and who is said to have a block.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { allocatorWords, damageOf, earlier, findOwners, freedTwice, linked, readHeaps, savedHeap, savedPlaces, spoils } = require('../server/heap.js');
const HeapView = require('../web/heap-view.js');
const { layout, makeHeap } = require('./esp/heap.js');

const base = 0x40800000;
const list = base + 0x100;
// A task, a hole, a list of two, a hole, a lost one, and what is left.
const sizes = [[64, true], [100, false], [32, true], [40, true], [200, false], [24, true], [1000, false]];
const read = (change = () => {}) => {
  const made = makeHeap(base, list, sizes);
  change(made);
  return { ...made, heaps: readHeaps(made, list, layout) };
};
// The same in an app with heap poisoning, so all blocks in use have guards.
const poisoned = (change) => read((made) => {
  sizes.forEach(([, used], index) => { if (used) [0xabba1234, 0, 0xbaad5678].forEach((value, at) => made.ram.writeUInt32LE(value, made.places[index] - base + 4 * at)); });
  change(made);
});

test('every block of a heap is found, with the numbers of ESP-IDF', () => {
  const { heaps, places } = read();
  assert.equal(heaps.length, 2);
  const [heap, other] = heaps;
  assert.deepEqual(heap.blocks, sizes.map(([size, used], index) => ({ address: places[index], size, free: !used })));
  assert.deepEqual([heap.name, heap.problem, heap.doubt, heap.low, heap.free], ['RAM', null, undefined, 900, 1316]);
  assert.deepEqual([other.name, other.unread, other.blocks.length], ['PSRAM', true, 0], 'a heap outside of the RAM is only named');
});

test('a heap that is broken or just changing is not shown as a good one', () => {
  const broken = read(({ ram, places }) => ram.fill('A', places[2] - base, places[3] - base));
  assert.equal(broken.heaps[0].blocks.length, 3, 'the blocks before the broken size still count');
  assert.match(broken.heaps[0].problem, new RegExp(`at 0x${(broken.places[3] - 4).toString(16)} is wrong`));
  assert.match(read(({ ram, handle }) => ram.writeUInt32LE(1000, handle + 4 - base)).heaps[0].doubt, /have 1316 free bytes, but ESP-IDF counted 1000/);
  const lock = (value) => read(({ ram, heap }) => ram.writeUInt32LE(value, heap + layout.lock - base)).heaps[0].doubt;
  assert.match(lock(0xabab), /in the middle of malloc/);
  assert.equal(lock(0), undefined, 'an app for one core never sets the lock');
  // The last block became shorter, and what is behind it looks like the end.
  assert.match(read(({ ram, places }) => ram.writeUInt32LE(996 + 1, places[6] - 4 - base)).heaps[0].problem, /is wrong/);
  assert.match(read(({ ram, handle }) => ram.writeUInt32LE(0xffffffff, handle + 8 - base)).heaps[0].problem, /was overwritten/);
  // Another version of the allocator, a list that leads nowhere, one that goes round, and no heap yet.
  assert.match(read(({ ram, control }) => ram.writeUInt32LE(0, control + 28 - base)).heaps[0].problem, /does not know/);
  assert.match(read(({ ram }) => ram.writeUInt32LE(0x1234, 0x100)).heaps[0].problem, /list of heaps is broken/);
  assert.match(read(({ ram, heap }) => ram.writeUInt32LE(heap, heap + layout.next - base)).heaps[1].problem, /list of heaps is broken/);
  assert.equal(readHeaps({ address: base, ram: Buffer.alloc(0x1000) }, list, layout), null);
});

test('the guards of heap poisoning show a block that was written past its end', () => {
  const guard = (asked, behind) => poisoned(({ ram, places }) => {
    ram.writeUInt32LE(0xabba1234, places[0] - base);
    ram.writeUInt32LE(asked, places[0] + 4 - base);
    ram.writeUInt32LE(behind, places[0] + 8 + 41 - base);
  }).heaps[0].blocks[0].guard;
  assert.deepEqual(guard(41, 0xbaad5678), { asked: 41, good: true });
  assert.deepEqual(guard(41, 0xbaad5600), { asked: 41, good: false });
  assert.deepEqual(guard(41, 0x3aad5678), { asked: 41, good: false, bad: 3 });
  assert.equal(guard(0xffffffff, 0xbaad5678).good, false, 'a size that does not fit is trusted');
});

test('the damage names the block that was written past its end, and the text that did it', () => {
  const made = read(({ ram, places, handle }) => {
    ram.write('a name that is far too long for it\0', places[2] - base);
    ram.writeUInt32LE(0x6d756874, handle + 4 - base); // free() counted the broken size before it crashed.
  });
  const { blocks } = made.heaps[0];
  Object.assign(blocks[0], { decoded: { path: 's_list' } });
  Object.assign(blocks[2], { decoded: { path: 'name', of: blocks[0].address } });
  const damage = damageOf(made, made.heaps);
  assert.deepEqual([damage.kind, damage.at, damage.text, damage.block.name], ['size', made.places[3] - 4, 'a name that is far too long for it', 's_list->name']);
  const good = read();
  assert.equal(damageOf(good, good.heaps), null);
  // With heap poisoning the guard is gone first, and the headers can still be right. After 21 bytes it lies in two words.
  const last = poisoned(({ ram, places }) => [0xabba1234, 21, 0, 0, 0, 0, 0, 0xad567800, 0x3a].forEach((value, at) => ram.writeUInt32LE(value, places[0] - base + 4 * at)));
  assert.equal(damageOf(last, last.heaps).at, last.places[0] + 32);
  const guarded = poisoned(({ ram, places }) => [0xabba1234, 20, 0, 0, 0, 0, 0, 0xbaad0078].forEach((value, at) => ram.writeUInt32LE(value, places[0] - base + 4 * at)));
  const { at, kind, block } = damageOf(guarded, guarded.heaps);
  assert.deepEqual([at, kind, block.size], [guarded.places[0] + 28, 'guard', 20]);
  const before = poisoned(({ ram, places }) => [0xabba1234, 0x20000014].forEach((value, index) => ram.writeUInt32LE(value, places[0] - base + 4 * index)));
  assert.deepEqual([damageOf(before, before.heaps).kind, damageOf(before, before.heaps).block.size], ['head', 64]);
});

test('a freed block that was changed is found, and one that free() has just begun with is not', () => {
  // The allocator points to the block before the size word. The end of a list is its own data.
  const link = (next, listed = true) => read(({ ram, places, control }) => {
    ram.writeUInt32LE(listed ? places[1] - 8 : control, control + 60 - base);
    ram.writeUInt32LE(next ?? control, places[1] - base);
    ram.writeUInt32LE(control, places[1] + 4 - base);
  });
  const good = link();
  assert.equal(damageOf(good, good.heaps), null);
  const bad = link(7);
  assert.deepEqual([damageOf(bad, bad.heaps).kind, damageOf(bad, bad.heaps).at], ['link', bad.places[1]]);
  const begun = link(0x3f800000, false);
  assert.equal(damageOf(begun, begun.heaps), null);
  // Two free blocks stand side by side until free() has made one of them.
  const beside = read(({ ram, places }) => { ram.writeUInt32LE(64 + 1, places[0] - 4 - base); ram.writeUInt32LE(100 + 3, places[1] - 4 - base); });
  assert.equal(beside.heaps[0].problem, null);
});

test('a wrong link that malloc() took over is found in the list, and a good one is known by its block', async () => {
  const made = (first) => read(({ ram, places, control }) => {
    ram.writeUInt32LE(control + 80, control + 32 - base);
    for (let at = control + 80; at < control + 100; at += 4) ram.writeUInt32LE(control, at - base);
    ram.writeUInt32LE(first ?? places[1] - 8, control + 84 - base);
    for (const at of [places[1], places[1] + 4]) ram.writeUInt32LE(control, at - base);
    ram.writeUInt32LE(places[1] - 8, places[2] - 8 - base); // The block behind a free one knows it.
  });
  const good = made();
  assert.equal(damageOf(good, good.heaps), null);
  const bad = made(base + 0x3000);
  const { kind, at, block } = damageOf(bad, bad.heaps);
  assert.deepEqual([kind, at, block], ['list', bad.control + 84, null]);
  const word = async (place) => (place % 4 ? null : good.ram.readUInt32LE(place - base));
  const known = (link) => linked(link, good.control, word);
  assert.deepEqual([await known(good.control), await known(good.places[1] - 8), await known(good.places[2] - 8), await known(base + 0x3000), await known(7)], [true, true, false, false, false]);
});

test('only a write into what belongs to the allocator at that time is the damage', () => {
  const { heaps, places } = read();
  assert.equal(spoils(places[2] - 4, heaps, []), true, 'the size of a block');
  assert.equal(spoils(places[1], heaps, heaps), true, 'the link of a free block');
  assert.equal(spoils(places[2], heaps, heaps), false, 'the data of a block in use');
});

test('the block that was freed twice is the free one whose address is on the stack', () => {
  const made = read(({ ram, places }) => { ram.writeUInt32LE(places[2], 0x3010); ram.writeUInt32LE(places[1], 0x3020); });
  assert.equal(freedTwice(made, made.heaps, base + 0x3000).block.address, made.places[1]);
  assert.equal(freedTwice(made, made.heaps, base + 0x3800), null);
});

test('a stack says how much of it was ever used', () => {
  const bytes = new Uint8Array(100).fill(0xa5, 0, 60);
  assert.match(HeapView.stack(bytes, 80).text, /at most 40 of its 100 bytes. 20 are in use now/);
  assert.match(HeapView.stack(bytes.fill(1), 80).text, /was full once, or the app does not mark/);
});

test('a block belongs to a task, a variable, another block or nobody', () => {
  const { heaps, places, ram } = read();
  const [stack, , first, second, , lost] = places;
  const write = (at, value) => ram.writeUInt32LE(value, at - base);
  write(base + 0x200, first);
  write(base + 0x210, first + 20); // A larger variable points into it.
  write(first, second);
  write(stack + 40, second); // A pointer on a stack says less than one in a block.
  write(stack + 8, lost); // This is below the stack pointer.
  write(first + 8, lost + 20); // The allocator points to the next block with the last word of this one.
  const symbols = [['s_list', 0x200, 4], ['s_table', 0x210, 64], ['xIsrStack', 0x300, 64]].map(([name, at, size]) => ({ name, address: base + at, size, object: true }));
  write(base + 0x300, lost);
  findOwners({ ram, address: base }, heaps, symbols, [{ task: base + 0x20, stack, top: stack, end: stack + 64, name: 'main' }], [stack + 32]);
  const owners = heaps[0].blocks.filter((one) => !one.free).map((one) => one.owner);
  assert.deepEqual(owners, [
    { kind: 'stack', root: 'task', name: 'main' }, { kind: 'global', root: 'global', name: 's_list', variable: base + 0x200 },
    { kind: 'block', root: 'global', name: 's_list', variable: base + 0x200, from: first }, undefined,
  ]);
  assert.deepEqual(HeapView.owners(heaps).map(({ name, bytes, count }) => [name, bytes, count]), [['s_list', 72, 2], ['main', 64, 1], ['No owner found', 24, 1]]);
  assert.match(HeapView.say(heaps[0].blocks[3]), /The block at 0x[0-9a-f]{8} points to it.*variable s_list/);
});

test('the allocator in the ROM of some chips has data of a fixed size', () => {
  const change = ({ ram, control }) => ram.fill(0, control + 16 - base, control + 40 - base);
  const made = makeHeap(base, list, sizes, 0x4000, 1736);
  change(made);
  const [heap] = readHeaps({ ...made, chip: 'esp32c6' }, list, layout);
  assert.deepEqual([heap.problem, heap.blocks.length], [null, sizes.length]);
  assert.match(readHeaps({ ...made, chip: 'esp32c5' }, list, layout)[0].problem, /does not know/);
});

test('a heap inside a block, and the records of task tracking, own nothing', () => {
  const { heaps, places, ram, other } = read(({ ram, other, places }) => ram.writeUInt32LE(places[2], other + 12 - base));
  assert.equal(heaps[0].blocks[2].heap, true);
  ram.writeUInt32LE(places[3], 0x200);
  ram.writeUInt32LE(places[5], places[3] - base);
  findOwners({ ram, address: base }, heaps, [{ name: 'task_stats', address: base + 0x200, size: 4, object: true }]);
  assert.deepEqual([3, 5].map((index) => heaps[0].blocks[index].owner.root), ['nobody', 'nobody']);
  assert.deepEqual(HeapView.owners(heaps).map(({ name, count }) => [name, count]), [['No owner found', 1], ['Only task tracking', 2]]);
  assert.match(HeapView.say(heaps[0].blocks[2]), /Another heap/);
});

test('the close view stays inside the heap', () => {
  const heap = { start: 1000, size: 10000 };
  const all = { from: 0, to: 10000 };
  assert.deepEqual(HeapView.around(heap, { address: 1008, size: 12 }, all), { from: 0, to: 4096 });
  assert.deepEqual(HeapView.around(heap, { address: 10900, size: 100 }, all), { from: 5904, to: 10000 });
  assert.equal(HeapView.around(heap, { address: 1500, size: 9000 }, all), all);
  const before = { from: 1000, to: 5096 };
  assert.equal(HeapView.around(heap, { address: 3000, size: 20 }, before), before, 'a block that can be seen moved the strip');
  assert.notEqual(HeapView.around(heap, { address: 6090, size: 20 }, before), before);
});

test('the words on holes tell fragments from the largest free piece', () => {
  const of = (...pieces) => HeapView.holes({ blocks: [{ size: 50 }, ...pieces.map((size) => ({ size, free: true }))] });
  assert.match(of().text, /Nothing is free/);
  assert.match(of(500).text, /^Not fragmented/);
  assert.match(of(100, 600, 300).text, /^40% .* in 2 smaller blocks .* largest free block has 600 bytes/);
  assert.match(of(1, 9000).text, /^Less than 1% .* in one smaller block/);
});

test('a core dump that ends a heap too early shows the blocks to look at first', () => {
  const { ram, heap, places } = makeHeap(base, list, sizes);
  const part = (address, size) => ({ address, bytes: ram.subarray(address - base, address - base + size) });
  const used = sizes.flatMap(([size, busy], index) => (busy ? [part(places[index], size)] : []));
  const [first, second, third] = used;
  ram.writeUInt32LE(first.address, 0x200);
  ram.writeUInt32LE(second.address, 0x204);
  first.bytes.fill('x');
  const variable = (name, address) => ({ name, address: base + address, size: 4, object: true });
  const symbols = [{ ...variable('registered_heaps', 0), address: list }, variable('s_name', 0x200), variable('s_other', 0x204)];
  const task = { task: third.address, stack: 0, top: 0, end: 0, name: 'radio' };
  const look = (blocks, tasks = [], more = symbols) => savedHeap([part(third.address, 16), part(base, 0x1100), ...blocks], more, tasks, layout);
  const proved = look([first, second], [task]);
  assert.deepEqual([proved.broken, proved.at, proved.lost], ['proved', second.address + second.bytes.length, ['radio']]);
  assert.deepEqual(proved.before.map(({ owner, used: full }) => [owner, full]), [['s_other', false], ['s_name', true]], 'the nearest is first, and the full one is marked');
  assert.match(proved.before[1].text, /^x+$/);
  assert.deepEqual(savedPlaces(proved).map(({ at }) => at), [first, second].map((one) => one.address + one.bytes.length), 'the end of the full block is searched first');
  assert.deepEqual([look(used, [task]).broken, savedPlaces(look(used, [task]))], [null, []], 'a heap that is whole');
  assert.deepEqual([look([first]).broken, look([first]).lost], ['likely', ['s_other']], 'a variable alone is no proof');
  // The allocator leaves the place of a free block in its last word, and the app did not write that.
  second.bytes.writeUInt32LE(second.address - 8, second.bytes.length - 4);
  assert.equal(look([first, second], [task]).before[0].used, false);
  const write = (part, values) => values.forEach((value, at) => part.bytes.writeUInt32LE(value, 4 * at));
  write(first, [0xabba1234, 20, 0, 0, 0, 0, 0, 0xbaad0078]);
  assert.equal(look(used).broken, null, 'data that looks like one guard, in an app without heap poisoning');
  used.slice(1).forEach((one) => write(one, [0xabba1234, 0, 0xbaad5678]));
  assert.equal(look([first], [task]).broken, 'guard');
  assert.deepEqual(savedPlaces(look([first], [task])), [{ kind: 'guard', at: first.address + 28 }], 'a guard says where it was overwritten');
  assert.deepEqual([look(used).broken, look(used).before[0].owner], ['guard', 's_name']);
  first.bytes.fill(0).writeUInt32LE(0xbaad5678, first.bytes.length - 4);
  assert.deepEqual([look(used).broken, look(used).at], ['guard', first.address], 'the guard in front was overwritten');
  assert.equal(savedHeap([part(third.address, 16)], symbols, [task], layout), null, 'the usual core dump has no heap');
  ram.writeUInt32LE(heap, heap + layout.next - base);
  assert.ok(look(used), 'a list that goes round ends');
});

test('a crash in the allocator leads to the block that it was at', () => {
  const { ram, heap, places } = makeHeap(base, list, sizes);
  const full = ram.readUInt32LE(heap + layout.end - base);
  const part = (address, size) => ({ address, bytes: ram.subarray(address - base, address - base + size) });
  const used = sizes.flatMap(([size, busy], index) => (busy ? [part(places[index], size)] : []));
  const symbols = [{ name: 'registered_heaps', address: list, size: 4, object: true }, { name: 's_old', address: base + 0x200, size: 4, object: true }, { name: 'heap_caps_free', address: 0x42000000, size: 64 }, { name: 'app', address: 0x42000100, size: 64 }];
  const end = (one) => one.address + one.bytes.length;
  const look = (word, more) => savedHeap([part(base, 0x1100), ...used], symbols, [], layout, { words: [0, word], ...more });
  const hole = used.findIndex((one, index) => used[index + 1] && used[index + 1].address !== end(one) + 4);
  ram.writeUInt32LE(end(used[hole]) + 4, 0x200);
  const freed = look(end(used[hole]) - 4);
  assert.deepEqual([freed.broken, freed.at, freed.next], ['freed', end(used[hole]), 's_old']);
  assert.deepEqual(savedPlaces(freed).map(({ kind, at }) => [kind, at]), [['link', end(used[hole]) + 4], ['link', end(used[hole]) + 8]]);
  assert.deepEqual(savedPlaces(look(end(used[hole]) - 4, { twice: true })), [{ kind: 'twice', at: end(used[hole]) }]);
  const last = used.at(-1);
  last.bytes.fill(0);
  assert.equal(look(end(last) - 4).broken, 'stopped');
  last.bytes.fill('x');
  const stopped = look(end(last) - 4, { twice: true });
  assert.equal(stopped.broken, 'stopped', 'a wrong size can look like a free block');
  assert.equal(savedPlaces(stopped).at(-1).kind, 'twice');
  ram.writeUInt32LE(end(last) + 4, heap + layout.end - base);
  assert.equal(look(end(last) - 4).broken, null, 'the end of a full heap');
  ram.writeUInt32LE(full, heap + layout.end - base);
  const next = used.findIndex((one, index) => used[index + 1]?.address === end(one) + 4);
  assert.equal(look(end(used[next]) - 4).broken, null, 'a block in use is no damage');
  assert.equal(savedHeap([part(base, 0x1100), ...used], symbols, [], layout, { words: [end(last) - 4, end(used[hole]) - 4] }).broken, null, 'one of two places');

  // Only a crash in the allocator counts, whose functions have no names in a new ROM.
  const stack = { address: base + 0x4000, bytes: Buffer.alloc(64) };
  stack.bytes.writeUInt32LE(0x42000010, 28);
  const words = (frames, rom, text = '', ra = []) => allocatorWords({ registers: [{ name: 'SP', value: stack.address }, { name: 'A0', value: 7 }, ...ra], frames }, [stack], symbols, text, () => rom);
  assert.equal(words([{ pc: 1, name: 'app' }], false).length, 0);
  assert.deepEqual(words([{ pc: 1, name: 'wrong_name' }], true).slice(0, 5), [stack.address, 7, 0, 0, 0]);
  assert.equal(words([{ pc: 1, name: 'block_next' }, { pc: 2, name: 'tlsf_free' }], false).length, 18);
  assert.equal(words([{ pc: 1, name: 'abort' }], false, 'assert failed: block_next tlsf/tlsf_block_functions.h:94 (x)').length, 18);
  assert.equal(words([{ pc: 1, name: 'app' }, { pc: 2, name: 'multi_heap_walk' }], false).length, 0, 'code of the app that looks at the heap');
  assert.equal(words([{ pc: 1, name: 'abort' }, { pc: 2, name: 'heap_caps_malloc' }], false).length, 0, 'no memory left');
  assert.equal(words([{ pc: 1, name: 'tlsf_check' }, { pc: 2, name: 'multi_heap_check' }], false).length, 0, 'a check of the heap');
  assert.equal(words([{ pc: 1, name: 'abort' }], false, 'assert failed: multi_heap_find_containing_block_impl multi_heap.c:459 (block_ptr)').length, 0, 'a question about the heap');
  assert.equal(words([{ pc: 1, name: 'tlsf_free' }, { pc: 2, name: 'tree_walk' }], false).length, 18, 'a function of the app with such a name');
  stack.bytes.writeUInt32LE(0x42000110, 12);
  assert.equal(words([{ pc: 1, name: 'wrong_name' }], true, '', [{ name: 'RA', value: 0x42000010 }]).length, 19, 'a function in the ROM that has called nothing');
  assert.equal(words([{ pc: 1, name: 'ets_delay_us' }], true).length, 0, 'other code in the ROM, with an old address on the stack');
});

test('a wrong size that is still possible hides where the damage began', () => {
  const { heaps, places } = read(({ ram, places: all }) => ram.fill('A', all[4] - 4 - base, all[4] - base));
  const damage = damageOf(read(({ ram, places: all }) => ram.fill('A', all[4] - 4 - base, all[4] - base)), heaps);
  assert.equal(damage.at, places[4] - 4);
  assert.deepEqual(earlier(damage, heaps).map(({ at }) => at), [places[3] - 4, places[1] - 4], 'only used blocks, the nearest first');
  assert.deepEqual(earlier({ kind: 'guard', at: damage.at }, heaps), []);
});
