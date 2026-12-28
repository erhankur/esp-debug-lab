// Makes the RAM of an app with one heap that can be read and one in PSRAM, as ESP-IDF keeps them.
'use strict';

const layout = { caps: 0, start: 12, end: 16, lock: 20, heap: 28, next: 32 };

// `sizes` has the size of each block and whether it is in use. A free one is never beside another.
// `own` is the size of what the allocator keeps for itself.
function makeHeap(address, list, sizes, length = 0x4000, own = 100) {
  const ram = Buffer.alloc(length);
  const word = (at, value) => ram.writeUInt32LE(value, at - address);
  const [heap, other, start] = [address + 0x1000, address + 0x1040, address + 0x2000];
  const [handle, control] = [start, start + 20];
  word(list, heap);
  const places = [];
  let at = control + own; // The size word of the first block.
  let before = 0;
  for (const [size, used] of sizes) {
    word(at, size + (used ? 0 : 1) + before);
    places.push(at + 4);
    before = used ? 0 : 2;
    at += size + 4;
  }
  word(at, before);
  const end = at + 4;
  const free = sizes.reduce((sum, [size, used]) => sum + (used ? 0 : size + 4), 4);
  const fill = (from, ...words) => words.forEach((value, index) => word(from + index * 4, value));
  fill(heap, 0x1800, 0, 0, start, end, 0xb33fffff, 0, handle, other);
  fill(other, 1 << 10, 0, 0, 0x42800000, 0x42900000, 0xb33fffff, 0, 0x42800000, 0);
  fill(handle, 0, free, Math.min(free, 900), end - handle - 20, control);
  word(control + 20, own);
  word(control + 28, control + 36);
  return { ram, address, heap, other, handle, control, places };
}

module.exports = { layout, makeHeap };
