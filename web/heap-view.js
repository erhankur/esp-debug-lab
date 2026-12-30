// Draws the heaps of a halted app. A strip shows each heap from its first to its last address
// and can be zoomed, and below stands what the chosen block holds. Names come from an ELF file and from the chip, so they are always written as text.
'use strict';
const HeapView = {};
{
  const whole = (value) => value.toLocaleString('en');
  const size = (bytes) => (bytes < 10240 ? `${whole(bytes)} bytes` : `${whole(Math.round(bytes / 1024))} KB`);
  const hex = (value, digits = 8) => value.toString(16).padStart(digits, '0');
  const make = (kind, name = '', text = '', more = {}) => Object.assign(document.createElement(kind), { className: name, textContent: text }, more);
  const step = 256; // So many bytes of a block are shown at once.

  // The colour of a block. One that only other blocks point to has a faded one of where the way begins.
  const kindOf = ({ free, owner, heap, hole }) => (free ? (hole ? 'hole' : 'free') : heap ? 'unknown' : !owner ? 'nobody' : `${owner.root}${owner.from === undefined ? '' : ' through'}`);

  // Who has a block, in a word or two.
  const nameOf = ({ free, owner, heap }) => (free ? 'free' : heap ? 'another heap' : !owner ? 'no owner' : owner.kind === 'stack' ? `${owner.name} stack` : owner.name);

  // The free pieces apart from the largest one, which is what is left for the app. The others are the
  // holes between its blocks, and `text` says how much of the free memory they take.
  HeapView.holes = ({ blocks }) => {
    const pieces = blocks.filter((one) => one.free);
    const largest = pieces.reduce((most, one) => (!most || one.size > most.size ? one : most), null);
    const holes = pieces.filter((one) => one !== largest);
    const sum = (list) => list.reduce((all, one) => all + one.size, 0);
    if (!largest) return { holes, text: 'Nothing is free.' };
    if (!holes.length) return { holes, text: 'Not fragmented. All free memory is one contiguous block.' };
    const share = Math.round(100 * sum(holes) / sum(pieces));
    return { holes, text: `${share || 'Less than 1'}% of the free memory is in ${holes.length === 1 ? 'one smaller block' : `${whole(holes.length)} smaller blocks`} between used ones. The largest free block has ${size(largest.size)}, and no larger allocation fits into this heap.` };
  };

  // Who has a block, in words.
  HeapView.say = ({ free, owner, heap }) => {
    if (free) return 'Free. What it held before can still be there.';
    if (heap) return 'Another heap is inside this block, which has its own picture.';
    if (!owner) return 'No task and no variable leads to it. It can be lost memory, or its pointer is in a register or in memory that was not read.';
    if (owner.root === 'nobody') return 'Only the task tracking of ESP-IDF knows it. It is one of its records, or lost memory.';
    const { kind, name, from } = owner;
    if (kind === 'stack') return `The stack of the task ${name}.`;
    if (kind === 'task') return `The control block of the task ${name}.`;
    if (kind === 'global') return `The variable ${name} points to it.`;
    return `The block at 0x${hex(from)} points to it. The way there begins at the ${owner.root === 'task' ? 'task' : 'variable'} ${name}.`;
  };

  // How much of a stack was ever used. FreeRTOS fills a new one with 0xa5, and the task uses it from
  // its end to its start. `top` is how many bytes lie below the stack pointer.
  HeapView.stack = (bytes, top) => {
    const never = bytes.findIndex((one) => one !== 0xa5);
    const unused = never < 0 ? bytes.length : never;
    const now = `${whole(bytes.length - top)} are in use now.`;
    return { unused, top, text: unused ? `This stack has used at most ${whole(bytes.length - unused)} of its ${whole(bytes.length)} bytes. ${now}` : `This stack has ${whole(bytes.length)} bytes and ${now} It was full once, or the app does not mark new stacks, so its highest use is not known.` };
  };

  // What each owner has in all heaps, the most first.
  HeapView.owners = (heaps) => {
    const all = new Map();
    for (const block of heaps.flatMap((heap) => heap.blocks)) {
      if (block.free || block.heap) continue;
      const { root = 'nobody', name = 'No owner found' } = block.owner ?? {};
      const key = `${root} ${name}`;
      const one = all.get(key) ?? { root, name, bytes: 0, count: 0, first: block };
      one.bytes += block.size;
      one.count += 1;
      const nearer = one.first.owner?.from !== undefined && block.owner?.from === undefined;
      if (block.size > one.first.size || (block.size === one.first.size && nearer)) one.first = block;
      all.set(key, one);
    }
    return [...all.values()].sort((one, other) => other.bytes - one.bytes);
  };

  // The part of a heap to show for a block, in bytes from the start of the heap. The part `before`
  // stays as long as the block can be seen well in it.
  HeapView.around = (heap, block, before) => {
    const [from, to] = [block.address - 4 - heap.start, block.address + block.size - heap.start];
    const now = before.to - before.from;
    if (from >= before.from && to <= before.to && (now <= 4096 || block.size > now / 40)) return before;
    const length = Math.min(heap.size, Math.max(4096, block.size * 1.5));
    const start = Math.min(Math.max(0, (from + to) / 2 - length / 2), heap.size - length);
    return { from: start, to: start + length };
  };

  const summary = (heap) => {
    const holes = heap.blocks.filter((one) => one.free);
    const used = heap.blocks.filter((one) => !one.free);
    const sum = (list) => list.reduce((all, one) => all + one.size, 0);
    const largest = holes.reduce((most, one) => Math.max(most, one.size), 0);
    return [
      ['Used', size(sum(used)), `in ${whole(used.length)} blocks`],
      ['Free', size(heap.free), `in ${whole(holes.length)} ${holes.length === 1 ? 'block' : 'blocks'}`],
      ['Largest free block', size(largest), 'before allocator overhead'],
      ['Minimum free', size(heap.low), 'since boot'],
    ];
  };

  // The strip of a heap, which can be zoomed like the timeline. `chosen` gives the block in the
  // frame, and `choose` and `step` say that somebody wants another one.
  function strip(heap, id, { chosen, choose, step: go }) {
    const bar = make('div', 'heap-bar');
    const part = make('span');
    const buttons = make('div', 'set zoom');
    for (const [name, text, label] of [['in', '+', 'Zoom in'], ['out', '−', 'Zoom out'], ['all', 'Fit', 'Show the whole heap']]) {
      const button = make('button', '', text, { title: label });
      button.setAttribute('aria-label', label);
      button.addEventListener('click', () => zoom.press(name));
      buttons.append(button);
    }
    bar.append(part, buttons);
    const box = make('div', 'heap-strip', '', { tabIndex: 0 });
    box.setAttribute('role', 'application');
    box.setAttribute('aria-label', `Blocks of the heap ${heap.name}. Left and right arrows go from one to the next, plus and minus zoom, 0 shows all`);
    const where = make('div', 'heap-where');
    const thumb = make('i');
    where.append(thumb);
    const ends = make('div', 'heap-ends');
    const [first, last] = [make('span'), make('span')];
    ends.append(first, last);

    const edges = (block) => [block.address - 4 - heap.start, block.address + block.size - heap.start];
    const blockAt = (event) => {
      const at = zoom.at(event);
      return heap.blocks.findLast((one) => edges(one)[0] <= at && at < edges(one)[1]);
    };
    const zoom = Zoom.create(box, {
      draw,
      length: () => heap.size,
      sides: () => [0, 0],
      ready: () => true,
      chosen: () => (chosen() ? edges(chosen()) : null),
      choose(event) {
        const block = blockAt(event);
        if (block) choose(block);
      },
      step: go,
    }, 64);
    zoom.view = { from: 0, to: heap.size };
    box.addEventListener('pointermove', (event) => {
      const block = blockAt(event);
      box.title = block ? `${nameOf(block)}, ${whole(block.size)} bytes at 0x${hex(block.address)}` : 'Allocator metadata or unknown';
    });

    // One path for all blocks of a kind, since a heap can have thousands.
    function draw() {
      const width = box.clientWidth;
      if (!width) return;
      const { from, to } = zoom.view;
      const x = (at) => (Math.min(to, Math.max(from, at)) - from) / (to - from) * width;
      const paths = new Map();
      const names = [];
      let holes = '';
      for (const block of heap.blocks) {
        const [start, end] = edges(block);
        if (end <= from || start >= to) continue;
        const [a, b] = [x(start), x(end)];
        const kind = kindOf(block);
        // A line of its own colour keeps a hole visible that is narrower than a pixel.
        if (block.hole) holes += `<rect class="hole" x="${a.toFixed(2)}" width="${(b - a).toFixed(2)}" height="100%" fill="url(#${id})"/>`;
        else paths.set(kind, `${paths.get(kind) ?? ''}M${a.toFixed(2)} 0H${(b - a > 4 ? b - 1 : b).toFixed(2)}V60H${a.toFixed(2)}Z`);
        if (b - a > 58) {
          const name = make('span', kind, nameOf(block));
          name.append(make('small', '', size(block.size)));
          Object.assign(name.style, { left: `${a}px`, width: `${b - a}px` });
          names.push(name);
        }
      }
      // The classes are fixed words and the numbers are worked out here.
      box.innerHTML = `<svg aria-hidden="true"><pattern id="${id}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="2" height="6"/></pattern>${[...paths].map(([kind, path]) => `<path class="${kind}" d="${path}"/>`).join('')}${holes}</svg>`;
      box.append(...names);
      const block = chosen();
      const [start, end] = block ? edges(block) : [to, to];
      if (end > from && start < to) {
        const frame = make('i', 'heap-mark');
        const wide = Math.max(8, x(end) - x(start));
        Object.assign(frame.style, { left: `${Math.min(width - wide, Math.max(0, (x(start) + x(end) - wide) / 2))}px`, width: `${wide}px` });
        box.append(frame);
      }
      const all = to - from >= heap.size;
      part.textContent = all ? `The whole heap, ${size(heap.size)}` : `${size(Math.round(to - from))} of ${size(heap.size)}`;
      first.textContent = `0x${hex(heap.start + Math.round(from))}`;
      last.textContent = `0x${hex(heap.start + Math.round(to))}`;
      where.classList.toggle('all', all);
      Object.assign(thumb.style, { left: `${100 * from / heap.size}%`, width: `${100 * (to - from) / heap.size}%` });
    }
    return { parts: [bar, box, where, ends], draw, show(block) {
      zoom.view = HeapView.around(heap, block, zoom.view);
    } };
  }

  // Shows a reading. `ram` are the bytes from `address` on. What it gives back chooses the block at
  // an address.
  HeapView.draw = (place, { heaps, address, ram, typed = true }, focus = null) => {
    const blocks = heaps.flatMap((heap) => heap.blocks);
    const used = blocks.filter((one) => !one.free && !one.heap).sort((one, other) => one.address - other.address);
    const heapOf = (block) => heaps.find((heap) => heap.blocks.includes(block));
    // The block that a word points to. The address of the last word is one that the allocator leaves behind.
    const target = (value) => {
      let [low, high] = [0, used.length];
      while (low < high) {
        const middle = (low + high) >> 1;
        if (used[middle].address <= value) low = middle + 1;
        else high = middle;
      }
      const one = used[low - 1];
      return one && value < one.address + one.size && value !== one.address + one.size - 4 ? one : null;
    };
    let shown = step;
    let chosen = null;
    let bytesOpen = null; // Whether the bytes are shown, once somebody chose that.

    const key = make('p', 'heap-key');
    for (const [kind, text] of [['task', 'Tasks'], ['global', 'Globals and statics'], ['nobody', 'No owner found'], ['free', 'Largest free block'], ['hole', 'Other free block'], ['unknown', 'Allocator metadata or unknown']]) key.append(make('span', kind, text));
    key.append(make('small', '', 'A faded color is reached through another block.'));

    const drawn = new Map();
    // The largest one is what most people look for, and one that was not read says the least.
    const order = [...heaps].sort((one, other) => Boolean(one.unread) - Boolean(other.unread) || other.size - one.size);
    const parts = order.map((heap, index) => {
      const part = make('section', 'heap');
      const title = make('h3', '', heap.name);
      title.append(make('small', '', `0x${hex(heap.start)}–0x${hex(heap.start + heap.size)}, ${size(heap.size)}`));
      part.append(title);
      if (heap.unread) part.append(make('p', '', 'Not inspected, since only the main internal RAM is read.'));
      if (heap.problem) part.append(make('p', 'bad', heap.problem));
      if (heap.doubt) part.append(make('p', 'doubt', `${heap.doubt} This can be incomplete. Resume it for a moment, halt it, and read again.`));
      const end = heap.start + heap.size;
      if (heaps.some((one) => one.start === end)) part.append(make('p', 'heap-next', `Another heap begins at 0x${hex(end)}, right after this one. ESP-IDF keeps them apart, so no block can reach from one into the other.`));
      if (!heap.blocks.length) return part;
      const figures = make('dl', 'heap-figures');
      // Sums of a part of the heap would look like those of all of it.
      for (const [name, value, more] of heap.problem ? [] : summary(heap)) {
        const one = make('div');
        one.append(make('dt', '', name), make('dd', '', value), make('dd', 'more', more));
        figures.append(one);
      }
      const { holes, text } = HeapView.holes(heap);
      for (const one of holes) one.hole = true;
      part.append(figures);
      if (!heap.problem) {
        const line = make('p', 'heap-holes', `${text} `);
        if (holes.length) {
          const button = make('button', '', holes.length === 1 ? 'Show the smaller block' : 'Show the next smaller block');
          button.addEventListener('click', () => choose(holes.find((one) => chosen.hole && heapOf(chosen) === heap && one.address > chosen.address) ?? holes[0]));
          line.append(button);
        }
        part.append(line);
      }
      const overrun = heap.blocks.filter((one) => one.guard?.good === false);
      if (overrun.length) {
        const line = make('p', 'bad', `Something wrote past the end of ${overrun.length === 1 ? 'a block' : `${whole(overrun.length)} blocks`}. `);
        const button = make('button', '', overrun.length === 1 ? 'Show it' : 'Show the next one');
        button.addEventListener('click', () => choose(overrun[(overrun.indexOf(chosen) + 1) % overrun.length]));
        line.append(button);
        part.append(line);
      }
      const own = strip(heap, `heap-hole-${index}`, {
        chosen: () => (heap.blocks.includes(chosen) ? chosen : null),
        choose: (block) => choose(block, 'stay'),
        step: (move) => choose(heap.blocks[heap.blocks.indexOf(chosen) + move] ?? (heap.blocks.includes(chosen) ? chosen : heap.blocks[0])),
      });
      part.append(...own.parts);
      drawn.set(heap, { part, own, holes });
      return part;
    });

    const detail = make('section', 'heap-block');
    detail.setAttribute('aria-live', 'polite');
    const table = make('table', 'hot heap-owners');
    const head = table.createTHead().insertRow();
    for (const [text, name] of [['Owner', ''], ['Bytes', 'number'], ['', ''], ['Blocks', 'number']]) head.append(make('th', name, text));
    const body = table.createTBody();
    const owners = HeapView.owners(heaps);
    for (const { root, name, bytes, count, first } of owners) {
      const row = body.insertRow();
      const button = make('button', root, name, { title: 'Show its largest block' });
      button.addEventListener('click', () => {
        choose(first);
        drawn.get(heapOf(first)).part.scrollIntoView({ block: 'start' });
      });
      const bar = make('span', `bar-of ${root}`);
      bar.style.width = `${100 * bytes / owners[0].bytes}%`;
      const cells = [button, whole(bytes), bar, whole(count)].map((one) => {
        const cell = row.insertCell();
        cell.append(one);
        return cell;
      });
      cells[1].className = cells[3].className = 'number';
    }

    // A button that leads to the block that a value points into, if there is one.
    function link(value, block, text) {
      const next = target(value);
      if (!next || next === block) return null;
      const button = make('button', 'word', text, { title: `Points to 0x${hex(value)}. Show that block` });
      button.addEventListener('click', () => choose(next));
      return button;
    }

    // What a block holds, by its header, its guards and the type of the pointer that leads to it.
    function meaning(block, before) {
      const { free, owner, guard, top, decoded } = block;
      const parts = [];
      const say = (text, name = '') => parts.push(make('p', name, text));
      if (guard?.good) say(`The app asked for ${whole(guard.asked)} bytes. The guards around them are intact.`);
      else if (guard) say(guard.front ? 'The leading guard of this block was overwritten.' : guard.asked > block.size - 12 ? 'The size that the heap keeps in front of this block was overwritten.' : 'Something wrote past the end of this block. Its trailing guard was overwritten.', 'bad');
      if (owner?.kind === 'stack') {
        const from = block.address + (guard ? 8 : 0);
        const bytes = ram.subarray(from - address, block.address + block.size - address);
        const { unused, top: below, text } = HeapView.stack(bytes, Math.max(0, top - from));
        const bar = make('div', 'heap-stack', '', { role: 'img', ariaLabel: text });
        for (const [name, title, count] of [['never', 'never used', unused], ['before', 'used before', below - unused], ['now', 'in use now', bytes.length - below]]) {
          if (count <= 0) continue;
          const piece = make('span', name, title, { title: `${title}, ${whole(count)} bytes` });
          piece.style.flexGrow = count;
          bar.append(piece);
        }
        parts.push(bar);
        say(text);
      } else if (decoded) {
        const { type, count, of, path, task, needs, text, says = [], rows, more } = decoded;
        for (const one of says) say(one, 'heap-says');
        const line = make('p', '', 'Type ');
        line.append(make('code', '', `${count ? `${whole(count)} × ` : ''}${type}`));
        if (task === undefined) line.append(', from the pointer ', make('code', '', path || '(no name)'));
        if (of !== undefined) line.append(' in the block at ', link(of, block, `0x${hex(of)}`) ?? `0x${hex(of)}`);
        line.append('.');
        parts.push(line);
        if (needs) say(`This type needs ${whole(needs)} bytes, so the block is too small for it. The pointer may be old or have another type in the code.`, 'doubt');
        else if (text) parts.push(make('pre', 'heap-text', text));
        else if (!rows) say('Single bytes have no fields. Only the app knows what they mean.');
        else parts.push(fields(block, rows));
        if (more) say('More fields follow, which are not shown.');
      } else if (!free && !block.heap && typed) say('No pointer with a type leads to it, so only its bytes are shown.');
      say(`The header of the block says ${whole(block.size)} bytes, ${free ? 'free' : 'in use'}, and that the block before it is ${before?.free ? 'free' : 'in use'}.`, 'heap-header');
      return parts;
    }

    function fields(block, rows) {
      const list = make('table', 'heap-fields');
      const names = list.createTHead().insertRow();
      for (const text of ['Field', 'Value', 'Type']) names.append(make('th', '', text));
      const items = list.createTBody();
      for (const { name, type, at, size: length, depth, value = '', to } of rows) {
        const row = items.insertRow();
        const [first, second, third] = [row.insertCell(), row.insertCell(), row.insertCell()];
        first.textContent = name || '(value)';
        first.style.paddingLeft = `${Math.max(0, depth - 1) * 16}px`;
        second.append((to !== undefined && link(to, block, value)) || value);
        third.textContent = type;
        const mark = (on) => {
          for (const one of detail.querySelectorAll('.heap-bytes .word')) one.classList.toggle('marked', on && Number(one.dataset.at) < at + length && Number(one.dataset.at) + 4 > at);
        };
        row.addEventListener('pointerenter', () => mark(true));
        row.addEventListener('pointerleave', () => mark(false));
      }
      const frame = make('div', 'heap-frame');
      frame.tabIndex = 0;
      frame.append(list);
      return frame;
    }

    // The bytes of a block. A word that points into a block leads there.
    function dump(block) {
      const pre = make('pre', 'heap-bytes');
      const { length } = ram.subarray(block.address - address, block.address - address + block.size);
      const end = Math.min(length, shown);
      for (let row = 0; row < end; row += 16) {
        const from = block.address - address + row;
        const line = ram.subarray(from, from + Math.min(16, end - row));
        pre.append(make('span', 'number', `${hex(address + from)}  `));
        for (let word = 0; word < 16; word += 4) {
          const four = line.subarray(word, word + 4);
          const text = [...four].map((one) => hex(one, 2)).join(' ');
          const value = four.length === 4 ? new DataView(four.buffer, four.byteOffset, 4).getUint32(0, true) : 0;
          const one = link(value, block, text) ?? make('span', 'word', text);
          one.dataset.at = row + word;
          pre.append(one);
          pre.append(' '.repeat(13 - text.length));
        }
        pre.append(make('span', 'ascii', [...line].map((one) => (one > 31 && one < 127 ? String.fromCharCode(one) : '.')).join('')), '\n');
      }
      return { pre, more: length - end };
    }

    // The strip moves to the block, unless it was chosen there, which is `stay`, or `more` of its
    // bytes are wanted.
    function choose(block, how = '') {
      if (how !== 'more') shown = step;
      const heap = heapOf(block);
      const { part: home, own, holes } = drawn.get(heap);
      if (detail.parentNode !== home) home.append(detail);
      chosen = block;
      if (!how) own.show(block);
      for (const { own: each } of drawn.values()) each.draw();
      const index = heap.blocks.indexOf(block);
      let words = HeapView.say(block);
      if (block.hole) {
        const [one, other] = [heap.blocks[index - 1], heap.blocks[index + 1]].map((side) => (side ? nameOf(side) : 'the end of the heap'));
        words = `Smaller free block ${holes.indexOf(block) + 1} of ${holes.length}. It lies between ${index ? one : 'the start of the heap'} and ${other}. ${words}`;
      }
      const title = make('h3', '', `${whole(block.size)} bytes at 0x${hex(block.address)}`);
      const move = make('span', 'heap-move');
      for (const [text, by] of [['Previous', -1], ['Next', 1]]) {
        const button = make('button', '', text, { disabled: !heap.blocks[index + by] });
        button.addEventListener('click', () => {
          choose(heap.blocks[index + by]);
          const next = detail.querySelectorAll('.heap-move button')[by < 0 ? 0 : 1];
          if (!next.disabled) next.focus();
        });
        move.append(button);
      }
      title.append(move);
      const { pre, more } = dump(block);
      const bytes = make('details');
      const open = make('summary', '', 'Bytes');
      const known = block.owner?.kind === 'stack' || block.decoded?.rows || block.decoded?.text;
      bytes.open = how === 'more' || (bytesOpen ?? !known);
      open.addEventListener('click', () => { bytesOpen = !bytes.open; });
      bytes.append(open, pre);
      detail.replaceChildren(title, make('p', '', words), ...meaning(block, heap.blocks[index - 1]), bytes);
      if (more > 0) {
        const button = make('button', '', `Show more, ${whole(more)} bytes are left`);
        button.addEventListener('click', () => {
          shown *= 4;
          choose(block, 'more');
        });
        bytes.append(button);
      }
    }

    const warn = typed ? [] : [make('p', 'doubt', 'The types of the app could not be read, so blocks are shown without their fields.')];
    place.replaceChildren(key, ...warn, ...parts, table);
    // The largest block in use is a better start than one of the many small ones.
    const start = blocks.find((one) => !one.heap && one.address <= focus && focus < one.address + one.size) ?? used.reduce((most, one) => (!most || one.size > most.size ? one : most), null) ?? blocks[0];
    if (start) choose(start, focus === null ? 'stay' : '');
    if (focus !== null) detail.scrollIntoView({ block: 'nearest' });
  };
}
if (typeof module !== 'undefined') module.exports = HeapView;
