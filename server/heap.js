// Finds the blocks of the heaps of ESP-IDF in the RAM of a halted chip, and who points to each.
// ESP-IDF keeps a list of heaps, and each heap is a row of blocks that begin with their size.
'use strict';

const overhead = 4; // Each block has its size before its data.
const holders = [0xcdcd, 0xabab]; // What the two cores write into a spinlock. An app for one core uses none.
const [psram, rtcram] = [1 << 10 | 1 << 21, 1 << 15];
// The allocator in the ROM of these chips keeps no size of its own data, which is always the same.
const fixed = { esp32c2: 1604, esp32c6: 1736, esp32h2: 1736 };
const [head, tail] = [0xabba1234, 0xbaad5678]; // What heap poisoning writes around the data of a block.
const hex = (value) => `0x${value.toString(16).padStart(8, '0')}`;

// What heap poisoning wrote around the data of a block, or undefined if the app does not use it.
function guardOf(bytes) {
  if (bytes.readUInt32LE(0) !== head) {
    // Without the head it is one of these blocks if the other guard still lies in its last bytes.
    const end = bytes.lastIndexOf('7856adba', undefined, 'hex');
    return end >= 8 && end > bytes.length - 20 ? { asked: end - 8, good: false, front: true } : undefined;
  }
  const asked = bytes.readUInt32LE(4);
  if (asked > bytes.length - 12) return { asked, good: false };
  // The guard follows the bytes that were asked for, so it can lie in two words.
  const bad = [0, 1, 2, 3].find((one) => bytes[8 + asked + one] !== (tail >>> 8 * one & 0xff));
  return { asked, good: bad === undefined, ...(bad && { bad }) };
}

// Heap poisoning is on for all blocks or for none. In an app without it a block can have the same value by chance.
function checkGuards(blocks) {
  const guarded = blocks.filter((one) => one.guard);
  if (2 * guarded.filter((one) => !one.guard.front).length <= blocks.filter((one) => !one.free).length) for (const block of guarded) delete block.guard;
}

// The heaps with their blocks, or null if the app has not made them yet. `layout` has the places of
// the fields of heap_t, which depend on the settings of the app. A heap whose blocks cannot be
// followed to its end has a `problem` and the blocks up to there.
function readHeaps({ chip, ram, address }, list, layout) {
  const word = (place) => (place % 4 === 0 && place >= address && place + 4 <= address + ram.length ? ram.readUInt32LE(place - address) : null);
  const heaps = [];
  const seen = new Set();
  let at = word(list);
  if (!at) return null;
  for (; at; at = word(at + layout.next)) {
    const again = seen.has(at) || seen.size === 32;
    seen.add(at);
    const [caps, start, end, lock, handle] = ['caps', 'start', 'end', 'lock', 'heap'].map((name) => word(at + layout[name]));
    if (again || start === null || end === null || handle === null || end <= start) {
      heaps.push({ name: 'Heap', start: at, size: 0, blocks: [], problem: `The list of heaps is broken at ${hex(at)}.` });
      break;
    }
    const all = caps | word(at + layout.caps + 4) | word(at + layout.caps + 8);
    const heap = { name: all & psram ? 'PSRAM' : all & rtcram ? 'RTC RAM' : 'RAM', start, size: end - start, blocks: [], problem: null };
    heaps.push(heap);
    if (start < address || end > address + ram.length) heap.unread = true;
    else if (handle) walk(heap, end, handle, lock);
    else heap.problem = 'ESP-IDF has not opened this heap yet.';
  }
  checkGuards(heaps.flatMap((heap) => heap.blocks));
  // ESP-IDF can make a heap inside a block of another one, as it does to keep some RAM for DMA.
  for (const block of heaps.flatMap((heap) => heap.blocks)) {
    if (!block.free && heaps.some(({ start }) => start >= block.address && start < block.address + block.size)) block.heap = true;
  }
  return heaps;

  function walk(heap, end, handle, lock) {
    const { start, blocks } = heap;
    const inside = (place) => place >= start && place + 4 <= end;
    // The allocator keeps its own data in front of the blocks, and all of it has to fit together.
    const [free, low, pool, control] = [4, 8, 12, 16].map((field) => word(handle + field));
    const known = handle === start && control === start + 20 && pool === heap.size - 20 && low <= pool;
    const size = word(control + 28) === control + 36 ? word(control + 20) : fixed[chip];
    if (!known || !size || size % 4 || !inside(control + size)) {
      heap.problem = 'This version of ESP-IDF keeps its heap in a way that ESP Debug Lab does not know, or the start of the heap was overwritten.';
      return;
    }
    Object.assign(heap, { free, low });
    let before = false; // Whether the block before is free, which each block knows of its neighbour.
    let place = control + size - overhead;
    for (;;) {
      const sized = inside(place + 4) ? word(place + 4) : null;
      const length = sized === null ? 0 : sized - sized % 4;
      const isFree = Boolean(sized & 1);
      const last = length === 0;
      const next = place + length + overhead;
      if (sized === null || Boolean(sized & 2) !== before || (last ? isFree || place + 8 !== end - end % 4 : length < 12 || next + 8 > end)) {
        heap.damage = { kind: 'size', at: place + 4, block: blocks.at(-1) };
        heap.problem = `The size of a block at ${hex(place + 4)} is wrong, so the blocks after it are not known. Something may have written past the end of the block before it.`;
        break;
      }
      if (last) break;
      const block = { address: place + 8, size: length, free: isFree };
      if (!isFree) block.guard = guardOf(ram.subarray(block.address - address, block.address - address + length));
      if (!block.guard) delete block.guard;
      blocks.push(block);
      before = isFree;
      place = next;
    }
    const holes = blocks.filter((one) => one.free);
    // The free blocks are in lists, whose links are in the blocks. An app that writes into a block after
    // it was freed breaks them. A block that free() has not put into its list yet has no links.
    const headers = new Set(holes.map((one) => one.address - 8));
    const listed = new Set(holes.map((one) => word(one.address)));
    for (let head = control; head < control + size; head += 4) listed.add(word(head));
    const leads = (link) => link === control || headers.has(link) || (heap.damage && link + 4 >= heap.damage.at && link < end);
    for (const block of holes.filter((one) => listed.has(one.address - 8))) {
      const at = [block.address, block.address + 4].find((one) => !leads(word(one)));
      if (at === undefined) continue;
      heap.damage = { kind: 'link', at, block };
      heap.problem = `The free block at ${hex(block.address)} was changed after it was freed.`;
      break;
    }
    // malloc() copies such a link into its own list when it gives the block away.
    const first = word(control + 28) === control + 36 ? word(control + 32) : null;
    for (let at = first; !heap.damage && at > control && at < control + size; at += 4) {
      if (leads(word(at))) continue;
      heap.damage = { kind: 'list', at, control };
      heap.problem = `A list of free blocks leads to ${hex(word(at))}, where no free block is.`;
    }
    // ESP-IDF counts the size words of the free blocks and what is behind the last block as free too.
    const counted = holes.reduce((sum, one) => sum + one.size + overhead, overhead + end % 4);
    if (holders.includes(lock)) heap.doubt = 'The target was halted in the middle of malloc or free.';
    else if (!heap.problem && counted !== free) heap.doubt = `The blocks have ${counted} free bytes, but ESP-IDF counted ${free}. The target may have been halted in the middle of malloc or free.`;
  }
}

// Says of each block in use who points to it, as `owner`. Its `kind` is stack or task for the memory
// of a task, global for a variable of the program, block for what only other blocks point to, and
// tracking for what only the task tracking of ESP-IDF knows, which has a pointer to every block.
// `from` is that block, and `name` is where the way to it begins, which is a task or a variable as
// `root` says. It is a hint and no proof, since a number can look like a pointer. `sps` are the stack
// pointers of the cores.
function findOwners({ ram, address }, heaps, symbols, tasks = [], sps = []) {
  const used = heaps.flatMap((heap) => heap.blocks.filter((one) => !one.free && !one.heap)).sort((one, other) => one.address - other.address);
  const find = (place) => {
    let [low, high] = [0, used.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (used[middle].address <= place) low = middle + 1;
      else high = middle;
    }
    const block = used[low - 1];
    // The allocator leaves pointers to the next block behind, and those are the address of the last word of this one.
    return block && place < block.address + block.size && place !== block.address + block.size - overhead ? block : null;
  };
  // The blocks that the words of a piece of memory point to.
  const targets = (from, size) => {
    const found = new Map();
    const end = Math.min(from + size, address + ram.length) - 3;
    for (let place = Math.max(address, from + (-from & 3)); place < end; place += 4) {
      const value = ram.readUInt32LE(place - address);
      const block = find(value);
      // Settings of ESP-IDF can put up to 12 bytes before what malloc gives.
      if (block) found.set(block, found.get(block) || value - block.address <= 12);
    }
    return found;
  };
  const stacks = [];
  for (const { task, stack, top, end, name } of tasks) {
    const [control, memory] = [find(task), find(stack)];
    if (control) control.owner = { kind: 'task', root: 'task', name };
    if (memory) {
      memory.owner = { kind: 'stack', root: 'task', name };
      // What lies below the stack pointer is not in use any more.
      memory.top = sps.find((sp) => sp >= stack && sp < end) ?? top;
      stacks.push(memory);
    }
  }
  // Variables do not overlap, so an ELF file whose variables are far larger than the RAM is wrong.
  let left = 4 * ram.length;
  // A pointer to the start of a block says more than one into it, and a small variable more than a large one.
  const best = new Map();
  const pointing = [];
  for (const { name, address: place, size, object } of symbols) {
    // The stack of the interrupts is full of old pointers.
    if (!object || /^(xIsrStack|task_stats)$/.test(name) || place + size <= address || place >= address + ram.length) continue;
    left -= Math.min(size, ram.length);
    if (left < 0) break;
    const found = targets(place, size);
    if (found.size) pointing.push([name, place]);
    for (const [block, exact] of found) {
      const old = best.get(block);
      if (!old || (exact && !old.exact) || (exact === old.exact && size < old.size)) best.set(block, { name: name.slice(0, 200), variable: place, exact, size });
    }
  }
  for (const [block, { name, variable }] of best) block.owner ??= { kind: 'global', root: 'global', name, variable };
  const follow = (blocks) => {
    for (const block of blocks) {
      const from = Math.max(block.address, block.top ?? 0);
      for (const [next] of targets(from, block.address + block.size - from)) {
        if (next.owner) continue;
        next.owner = { ...block.owner, kind: 'block', from: block.address };
        blocks.push(next);
      }
    }
  };
  // A stack holds old pointers too, so it is the last place to look.
  follow(used.filter((one) => one.owner && one.owner.kind !== 'stack'));
  follow(stacks);
  const tracking = symbols.find((one) => one.name === 'task_stats');
  const records = tracking ? [...targets(tracking.address, 4).keys()].filter((one) => !one.owner) : [];
  for (const block of records) block.owner = { kind: 'tracking', root: 'nobody', name: 'Only task tracking' };
  follow(records);
  return pointing;
}

// What a pointer path in the C code would call this block, such as s_list->next->name.
function pathOf(block, blocks) {
  const { decoded, owner } = block;
  if (!decoded) return owner?.kind === 'global' ? owner.name : null;
  if (decoded.task !== undefined) return null;
  const parts = [];
  for (let one = decoded; one && parts.length < 8; one = blocks.find(({ address }) => address === one.of)?.decoded) {
    parts.unshift(one.path);
    if (one.of === undefined) return parts.reduce((all, part) => `${all}${part.startsWith('[') ? '' : '->'}${part}`);
  }
  return null;
}

// Which guard of a block was overwritten, and where. If its size is wrong too, it is the one in front.
const guardPlace = ({ address, size, guard }) => (guard.front ? { kind: 'head', at: address } : guard.asked <= size - 12 ? { kind: 'guard', at: (address + 8 + guard.asked + (guard.bad ?? 0)) & ~3 } : { kind: 'head', at: address + 4 });

// The first damage in the heaps, or null. `at` is the damaged word and `kind` says what it is, the guard
// or the size behind `block`, the head that heap poisoning puts before it, or the link of the freed `block`.
// A `list` of the allocator has no block, but the place of its data as `control`. `text` is what was written over a guard
// or a size, if it is text that begins in front of it.
function damageOf({ ram, address }, heaps) {
  const blocks = heaps.flatMap((heap) => heap.blocks);
  const spoiled = blocks.find((one) => one.guard?.good === false);
  const heap = heaps.find((one) => one.damage && one.blocks.length);
  const { kind, at, block, control } = spoiled ? { ...guardPlace(spoiled), block: spoiled } : heap?.damage ?? {};
  if (kind === 'list') return { kind, at, text: null, block: null, control };
  if (!block || at < address || at + 4 > address + ram.length) return null;
  const readable = (place) => place >= 0 && place < ram.length && ram[place] > 31 && ram[place] < 127;
  let [from, to] = [at - address, at - address];
  while (from > block.address - address && readable(from - 1)) from -= 1;
  while (to < from + 200 && readable(to)) to += 1;
  const text = (kind === 'guard' || kind === 'size') && from < at - address && to > at - address && to - from >= 4 ? ram.toString('latin1', from, to) : null;
  return { kind, at, text, block: about(block, blocks) };
}

const about = (block, blocks) => ({ address: block.address, size: block.guard?.good || block.guard?.asked <= block.size - 12 ? block.guard.asked : block.size, free: block.free, owner: block.owner?.name ?? null, name: pathOf(block, blocks) });

// Where else the damage can have begun. A size that is wrong but still possible leads on to a place behind
// it, so the ends of the used blocks before that place count too, the nearest first.
function earlier({ kind, at }, heaps) {
  if (kind !== 'size') return [];
  const { blocks } = heaps.find((heap) => heap.blocks.some((one) => one.address + one.size === at)) ?? { blocks: [] };
  return blocks.filter((one) => !one.free && one.address + one.size < at).slice(-3).reverse().map((one) => ({ kind, at: one.address + one.size, text: null, block: about(one, blocks) }));
}

// The same places in what `savedHeap` found. A block that is used up to its end comes first.
function savedPlaces({ broken, at, before, again }) {
  if (broken === 'guard') return [{ kind: 'guard', at }];
  const twice = { kind: 'twice', at };
  if (broken === 'twice') return [twice];
  // A free block begins with the addresses of two others.
  const links = [0, 4].map((place) => ({ kind: 'link', at: at + overhead + place, text: null, block: { address: at + overhead, size: null, free: true, owner: null, name: null } }));
  if (broken === 'freed') return links;
  const ends = before.filter((one) => one.used).map((one) => one.address + one.size);
  return broken ? [...[...new Set([...ends, at])].map((one) => ({ kind: 'size', at: one })), ...(broken === 'stopped' ? [...links, ...(again ? [twice] : [])] : [])] : [];
}

// The block that the app wanted to free although it was free, or null. Its address is still on the
// stack of the crashed task, whose innermost words come first. Heap poisoning gives the app a later one.
function freedTwice({ ram, address }, heaps, sp) {
  const free = new Map(heaps.flatMap((heap) => heap.blocks).filter((one) => one.free).flatMap((one) => [[one.address, one], [one.address + 8, one]]));
  for (let place = sp - address; place >= 0 && place + 4 <= ram.length && place < sp - address + 1024; place += 4) {
    const block = free.get(ram.readUInt32LE(place));
    if (block) return { kind: 'twice', at: block.address - overhead, text: null, block: about(block, []) };
  }
  return null;
}

// Whether a link of the allocator is good, which is the end of a list or a free block that the block
// behind it knows too. `read` gives a word of the RAM or null.
async function linked(link, control, read) {
  if (link === control) return true;
  const size = link % 4 ? null : await read(link + 4);
  return Boolean(size & 1) && await read(link + size - size % 4 + overhead) === link;
}

// Whether a write that was not made by the allocator did damage. The heaps are those before and after it.
function spoils(at, before, after) {
  const blocks = (heaps) => heaps.flatMap((heap) => heap.blocks);
  const own = ({ address, free, guard }) => at === address - overhead || ((free || guard) && (at === address || at === address + 4));
  const bad = new Set(blocks(after).filter((one) => one.guard?.good === false).map((one) => one.address));
  return blocks(before).some((one) => own(one) || (one.guard?.good && bad.has(one.address)));
}

// The words that a task had in its registers and at the top of its stack if it crashed in malloc or free, or
// else none. An assert names its file. No file has the names of the ROM of a newer chip, so for an exception
// there the function counts that called the ROM.
function allocatorWords({ registers, frames }, pieces, symbols, text, inRom) {
  const sp = registers.find((one) => one.name.toLowerCase() === 'sp')?.value;
  const piece = pieces.find(({ address, bytes }) => sp % 4 === 0 && sp >= address && sp < address + bytes.length);
  const stack = [];
  for (let at = sp; piece && at + 4 <= piece.address + piece.bytes.length && at < sp + 512; at += 4) stack.push(piece.bytes.readUInt32LE(at - piece.address));
  const caller = () => {
    // It is in RA until the function calls another one, and in the last word of its frame.
    const names = [registers.find((one) => one.name.toLowerCase() === 'ra')?.value, ...stack.filter((_, index) => index % 4 === 3)].map((one) => symbols.find(({ address, size, object }) => !object && one > address && one <= address + size)?.name);
    return names.find(Boolean) ?? '';
  };
  // These only look at the heap, which can be good then.
  const looks = (name) => /^(tlsf|multi_heap|heap_caps)_\w*(walk|check|dump|info|containing)/.test(name);
  const inside = /assert failed: \S+ \S*(tlsf|multi_heap)/.test(text) ? !looks(/assert failed: (\S+)/.exec(text)[1]) : !frames.some((one) => looks(one.name))
    && (frames.some((one) => /^(tlsf|multi_heap)_/.test(one.name)) || (inRom(frames[0]?.pc) && /^(multi_heap|heap_caps|aligned_or_unaligned)_/.test(caller()) && !looks(caller())));
  return inside ? [...registers.map((one) => one.value), ...stack] : [];
}

// What a core dump file says about the heaps, or null if it does not have them. It has the data of the blocks
// in use, but not the sizes between them. ESP-IDF follows the blocks of a heap and stops at the first size
// that is wrong, so a task or a variable that points behind the last block shows that the heap is `broken`.
// Only a task proves it, since a variable can point to a block that was freed. `before` are the
// last blocks up to that place, the nearest first. `used` says that the app wrote to the last bytes of one.
// `words` are those of a crash in the allocator. It has the place of the header that it works on there, 4 bytes
// before the end of the block in front. No used block at that place means that it `stopped` there. If more
// blocks follow, the size was good, so the block was `freed` before and then written to. `twice` says that the
// allocator found it free.
function savedHeap(pieces, symbols, tasks, layout, { words = [], twice = false } = {}) {
  const near = 1 << 20; // The RAM of the chip has no larger gap. PSRAM is far away and is not looked at.
  const list = symbols.find((one) => one.name === 'registered_heaps')?.address;
  const own = pieces.findIndex(({ address, bytes }) => list >= address && list + 4 <= address + bytes.length);
  if (own < 0 || !layout) return null;
  let [from, to] = [pieces[own].address, pieces[own].address + pieces[own].bytes.length];
  const inside = pieces.filter((one) => one.bytes.length >= 4 && one.address % 4 === 0).sort((one, other) => one.address - other.address);
  for (const { address, bytes } of inside) if (address >= from && address <= to + near) to = Math.max(to, address + bytes.length);
  for (const { address, bytes } of inside.toReversed()) if (address < from && address + bytes.length + near >= from) from = address;
  const ram = Buffer.alloc(to - from);
  for (const { address, bytes } of inside) if (address >= from && address + bytes.length <= to) bytes.copy(ram, address - from);
  const word = (place) => (place % 4 === 0 && place >= from && place + 4 <= to ? ram.readUInt32LE(place - from) : 0);

  const heaps = [];
  for (let at = word(list); at && heaps.length < 32; at = word(at + layout.next)) heaps.push({ start: word(at + layout.start), end: word(at + layout.end), blocks: [] });
  // The tasks come before the variables in the file, and the heaps after them, each from its start.
  for (const { address, bytes } of pieces.slice(own + 1)) {
    const heap = inside.some((one) => one.address === address) && heaps.find(({ start, end }) => address >= start && address + bytes.length <= end && address >= from && end <= to + near);
    if (!heap || address < (heap.blocks.at(-1)?.address ?? 0)) continue;
    heap.blocks.push({ address, size: bytes.length, free: false, guard: guardOf(bytes) });
  }
  const full = heaps.filter((heap) => heap.blocks.length);
  if (!full.length) return null;
  checkGuards(full.flatMap((heap) => heap.blocks));
  const behind = ({ blocks }) => blocks.at(-1).address + blocks.at(-1).size;
  // What was allocated at the place where a heap ends in the file. Its size is not known, so it gets the smallest one.
  const nexts = full.map((heap) => ({ address: behind(heap) + overhead, size: 12, free: false }));
  const places = [...new Set(words)].flatMap((place) => {
    const heap = full.find(({ blocks }) => blocks.some((one, index) => one.address + one.size - overhead === place && blocks[index + 1]?.address !== place + 2 * overhead));
    // Behind the last block of a heap that is full is only its end.
    return heap && place + 2 * overhead + 12 < heap.end ? [{ heap, at: place + overhead }] : [];
  });
  const stopped = places.length === 1 ? places[0] : null; // With more of them it is not known which one is bad.
  if (stopped && stopped.at !== behind(stopped.heap)) nexts.push({ address: stopped.at + overhead, size: 12, free: false });
  findOwners({ ram, address: from }, [...full, { blocks: nexts }], symbols, tasks);

  const about = (block) => {
    const bytes = ram.subarray(block.address - from, block.address - from + block.size);
    const text = /^[\x20-\x7e]{4,}/.exec(bytes.toString('latin1', 0, 200))?.[0] ?? null;
    const last = bytes.readUInt32LE(bytes.length - 4);
    // The allocator leaves the place of the block there when it was free before.
    // A stack is used from its end, and a TCB is always full.
    const used = block.guard ? !block.guard.good : !['stack', 'task'].includes(block.owner?.kind) && last !== 0 && last !== block.address - 8;
    return { address: block.address, size: block.size, owner: block.owner?.name ?? null, global: block.owner?.kind === 'global', variable: block.owner?.variable ?? null, used, text };
  };
  const spoiled = full.flatMap((heap) => heap.blocks).find((one) => one.guard?.good === false);
  if (spoiled) return { broken: 'guard', at: guardPlace(spoiled).at, before: [about(spoiled)], next: null, lost: [] };
  const variables = symbols.filter(({ object, name, address, size }) => object && size <= 4096 && address >= from && address + size <= to && !/^(xIsrStack|task_stats)$/.test(name));
  const found = full.map((heap, index) => {
    const end = behind(heap);
    const lost = (place) => place > end && place < heap.end;
    const gone = tasks.filter((one) => lost(one.task));
    const pointing = variables.filter(({ address, size }) => {
      for (let at = address + (-address & 3); at + 4 <= address + size; at += 4) if (lost(word(at))) return true;
      return false;
    });
    return { broken: gone.length ? 'proved' : pointing.length ? 'likely' : null, at: end, before: heap.blocks.slice(-4).reverse().map(about), next: nexts[index].owner?.name ?? null, lost: (gone.length ? gone : pointing).map(({ name }) => name).slice(0, 3) };
  });
  const proved = found.find((one) => one.broken === 'proved');
  if (stopped && !proved) {
    const { heap: { blocks }, at } = stopped;
    const before = blocks.filter((one) => one.address < at).slice(-4).reverse().map(about);
    const last = at === behind(stopped.heap);
    // Garbage in the size can look like a free block too. If more blocks follow, the size was good.
    const broken = last ? 'stopped' : twice ? 'twice' : 'freed';
    // The crashed task has the address on its stack anyway, so only a variable says more.
    const { owner } = nexts.find((one) => one.address === at + overhead);
    return { broken, at, before, next: owner?.kind === 'global' ? owner.name : null, lost: [], ...(twice && last && { again: true }) };
  }
  return proved ?? found.find((one) => one.broken) ?? { broken: null, at: null, before: [], next: null, lost: [] };
}

module.exports = { allocatorWords, damageOf, earlier, findOwners, freedTwice, linked, readHeaps, savedHeap, savedPlaces, spoils };
