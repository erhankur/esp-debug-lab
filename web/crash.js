// Finds a crash in what the app printed, and shows what the tools of ESP-IDF say about it.
'use strict';
const Crash = {};
{
  const Words = typeof Resets === 'undefined' ? require('./resets.js') : Resets;
  // A terminal can put the time before each line.
  const plain = (text) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '').trim().replace(/^\[?\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:[.,]\d+)?\]?\s+/, '');
  const reasons = /Guru Meditation Error.*|abort\(\) was called.*|assert failed.*|\*\*\*ERROR\*\*\*.*|Task watchdog got triggered/;
  // Only these lines count for the decoder. The monitor of ESP-IDF writes names of functions between them.
  const printedState = /^(Core +\d register dump:|[A-Z][A-Z0-9_/-]* *: *0x[0-9a-f]{8}\b.*|Stack memory:|[0-9a-f]{8}: (0x[0-9a-f]{8} ?)+)$/;
  const sign = /^(Guru Meditation Error|abort\(\) was called|assert failed|Core +\d register dump:|=+ CORE DUMP START =+)/;

  const dumped = /^Core +\d register dump:/;
  const boots = /^(Rebooting\.\.\.|ESP-ROM:)/;
  const begins = /^(Guru Meditation Error|abort\(\) was called|assert failed|Rebooting\.\.\.|ESP-ROM:)/;

  // The last crash in these lines, or null. Its core dump is the best to have. Without one there
  // may be the registers with the stack. A debugger that halts the chip lets neither come.
  // `signs` say why the chip restarted, which can also be without a crash that printed anything.
  Crash.find = (lines) => {
    const all = lines.map(({ text }) => plain(text));
    // The ROM names the first register PC and not MEPC. It only prints if the panic handler of ESP-IDF could not run.
    const last = all.findLastIndex((one, at) => sign.test(one) && !all.slice(at, at + 3).some((next) => /^PC +: 0x/.test(next)));
    const signs = Words.find(all, last);
    return last < 0 && !signs ? null : { ...(last < 0 ? {} : crashIn(all, last)), ...(signs && { signs }) };
  };

  const crashIn = (all, last) => {
    const end = all.findLastIndex((one) => /^=+ CORE DUMP END =+$/.test(one));
    const start = all.slice(0, Math.max(0, end)).findLastIndex((one) => /^=+ CORE DUMP START =+$/.test(one));
    // A chip with two cores prints the one that crashed first, and then the other one.
    const second = all.findLastIndex((one) => dumped.test(one));
    const first = all.slice(0, Math.max(0, second)).findLastIndex((one) => dumped.test(one) || begins.test(one));
    const both = first >= 0 && dumped.test(all[first]) && all[first].match(/\d/)[0] !== all[second].match(/\d/)[0];
    const registers = both ? first : second;
    if (start >= 0 && last <= start) return { dump: all.slice(start + 1, end).filter((one) => /^[A-Za-z0-9+/]+=*$/.test(one)).join('\n') };
    if (registers < 0 || all.slice(registers + 1).some((one) => /^(Guru Meditation Error|abort\(\) was called|assert failed)/.test(one))) return {};
    const printed = all.slice(registers).map((one) => /^ELF file SHA256: +([0-9a-f]+)/.exec(one)?.[1]).find(Boolean);
    const rest = all.slice(registers, both ? second : undefined);
    const stack = rest.findLastIndex((one) => /^[0-9a-f]{8}: (0x[0-9a-f]{8} ?)+$/.test(one));
    const before = all.slice(Math.max(0, registers - 15), registers);
    const reason = before.slice(before.findLastIndex((one) => dumped.test(one) || boots.test(one)) + 1).findLast((one) => reasons.test(one));
    return stack < 0 ? {} : { panic: `${rest.slice(0, stack + 1).filter((one) => printedState.test(one)).join('\n')}\n`, ...(printed && { printed }), ...(reason && { reason: reasons.exec(reason)[0] }) };
  };

  // The core dump in a file as plain bytes, 'app' for the ELF file of an app, or null for anything else.
  // ESP-IDF gives it as an ELF file, with a small head in front as it is in the flash, or as base64. The
  // text can also stand in the log of a serial port.
  Crash.dumpOf = (bytes) => {
    const elf = (all, at) => [0x7f, 0x45, 0x4c, 0x46].every((one, index) => all[at + index] === one);
    const word = (all, at) => new DataView(all.buffer, all.byteOffset).getUint32(at, true);
    // Before ESP-IDF 6 there was also a binary form without an ELF file in it.
    const binary = (all) => all.length > 24 && word(all, 0) > 24 && word(all, 0) <= all.length && [1, 2, 3].includes(word(all, 4) & 0xffff) && word(all, 4) >>> 16 < 64;
    const holds = (all) => [0, 12, 20, 24].some((at) => elf(all, at)) || binary(all);
    if (elf(bytes, 0) && bytes[16] !== 4) return 'app';
    if (holds(bytes)) return bytes;
    const text = new TextDecoder('latin1').decode(bytes);
    const coded = text.includes('CORE DUMP START') ? Crash.find(text.split('\n').map((one) => ({ text: one })))?.dump : /^[A-Za-z0-9+/=\s]+$/.test(text) ? text : null;
    if (!coded) return null;
    try {
      // ESP-IDF codes each line by itself, so there can be a = in the middle.
      const lines = coded.split(/\s+/).map((one) => atob(one));
      const plain = new Uint8Array(lines.reduce((sum, one) => sum + one.length, 0));
      let at = 0;
      for (const line of lines) for (let index = 0; index < line.length; index += 1) plain[at++] = line.charCodeAt(index);
      return holds(plain) ? plain : null;
    } catch {
      return null;
    }
  };

  const sources = {
    file: ['the core dump file', ''],
    chip: ['the registers and the RAM of the halted target', 'Capture an instruction trace to inspect the execution before the crash.'],
    dump: ['the core dump in the UART console', ''],
    panic: ['the printed registers and the stack', 'A core dump would say more. ESP-IDF prints one if its setting for core dumps is UART.'],
  };

  const hex = (value) => `0x${value.toString(16).padStart(8, '0')}`;

  // The lines around a call, with its own line marked.
  Crash.source = (source) => (source ? `<pre>${source.lines.map((line, index) => {
    const number = source.from + index;
    const row = `${String(number).padStart(5)}  ${DebugWords.escape(line)}`;
    return number === source.line ? `<mark>${row}</mark>` : row;
  }).join('\n')}</pre>` : '');

  const ownCall = Crash.ownCall = (calls) => DebugWords.escape(calls.find((one) => / at (?!components\/(heap|esp_libc|freertos)\/)/.test(one)) ?? calls[0] ?? 'code without a name');
  // In the heap the search checks that the write broke it, which proves the damage too. Elsewhere only the write itself is proven.
  const proves = (by) => Boolean(by && !by.of && !by.earlier);
  // The code that the search found. The title of a proven finding already names it.
  const written = (by, twice) => (by ? `${proves(by) && !twice ? '' : `<h4>${DebugWords.sure(twice ? 'likely' : 'confirmed')}${twice ? 'Previously freed by' : 'Written by'} ${ownCall(by.calls)}</h4>`}<p>${twice ? 'A hardware watchpoint captured how the block was marked as free' : 'Captured by a hardware watchpoint'} ${Crash.where(by)}.</p>${Crash.source(by.source)}<p>Call stack</p><pre>${by.calls.map(DebugWords.escape).join('\n')}</pre>` : '');

  const refused = 'The check of ESP-IDF refused to free it.';
  // The owner is the task or the variable from which the pointers lead to the block.
  const blockOf = (owner) => (owner ? `a heap block referenced by <code>${DebugWords.escape(owner)}</code>` : 'a heap block without a known owner');

  // What the heap says about the crash. Its damage is often older than the crash and from other code. Who
  // did it is only known after the search, so before that the text names the place and what is usual.
  const damaged = ({ kind, at, text, block }, by, live, alone) => {
    const { escape } = DebugWords;
    const name = !block ? '' : block.name ? `<code>${escape(block.name)}</code>` : blockOf(block.owner);
    const size = !block ? '' : block.size === null ? `the address ${hex(block.address)}` : `${block.size.toLocaleString('en')} bytes at ${hex(block.address)}`;
    const wrote = text ? ` The text <code>${escape(text)}</code> goes over it.` : '';
    const twice = kind === 'twice';
    const guess = (usual) => (proves(by) ? '' : ` ${usual}`);
    const what = {
      guard: `The trailing guard of ${name}, which has ${size}, was overwritten at ${hex(at)}.${wrote}${guess('Usually something wrote past the end of this block.')}`,
      size: proves(by) && text ? `${name[0].toUpperCase()}${name.slice(1)}, ${size}, overflowed into the adjacent heap header at ${hex(at)}. The text is <code>${escape(text)}</code>.` : `The heap header after ${name}, which has ${size}, was overwritten at ${hex(at)}.${wrote}${guess('Often this block was written past its end, but a wrong index or pointer of other code does the same.')}`,
      head: `The ${at === block?.address ? 'leading guard' : 'size that the heap keeps in front'} of ${name}, which has ${size}, was overwritten at ${hex(at)}. Something wrote before the start of this block, or far past the end of another one.`,
      link: `The free block with ${size} was changed at ${hex(at)} after it was freed. Usually something still uses an old pointer.`,
      list: `The list of free blocks at ${hex(at)} leads to a place where no free block is. Usually a link in a freed block was overwritten, and <code>malloc</code> took it over later. The search follows it back to that block.`,
      twice: `The block with ${size} was freed again although it was free. The crash shows the second free, not the first.`,
    }[kind];
    const earlier = by?.earlier?.map((one) => `<li>${ownCall(one.calls)}, ${Crash.where(one)}</li>`).join('');
    return `${twice ? finding(null, 'A block was freed twice.', 'likely', refused) : finding(by, 'Heap corruption detected', 'confirmed', 'It was read from the RAM of the halted target.', alone ? ', but no crash was found.' : elsewhere)}<p>${what}</p>`
      + written(by, twice)
      + (earlier ? `<p>The same address was also freed before that, the newest first. Other code can get a freed block in between, so look for the one that keeps an old pointer.</p><ol>${earlier}</ol>` : '')
      + (live ? `<p>${by ? '' : `<button data-writer="heap">${twice ? 'Identify previous deallocation' : 'Identify write origin'}</button> `}${block ? `<button data-heap="${block.address}">Show the block in the heap</button>` : ''}</p>`
        + (by ? '' : '<small>This resets the target and runs the app again. It works if the app uses the same address again.</small>') : '')
      + '</details>';
  };

  // The first lines of a finding, with how well it is known and why. `open` ends the title as long as the writer is not known.
  const finding = (by, title, level, why, open = '') => (proves(by)
    ? `<details class="reason" open><summary>${DebugWords.sure('confirmed')}${title}. Corrupting write by ${ownCall(by.calls)}</summary>`
    : `<details class="reason" open><summary>${DebugWords.sure(level)}${title}${open}</summary><small>${why}</small>`);
  const elsewhere = '. The crash site may not be the cause.';
  // Where in the allocator the crashed task was, and which call of the app led there.
  const allocator = (tasks = []) => {
    const inside = (tasks.find((one) => one.crashed)?.frames ?? []).filter(({ name, file }) => name && (/\/heap\//.test(file ?? '') || /^(tlsf|multi_heap|heap_caps)_|^(malloc|calloc|realloc|free)$/.test(name)));
    const call = inside.find(({ name }) => /^(malloc|calloc|realloc|free)$/.test(name));
    const code = ({ name }) => `<code>${DebugWords.escape(name)}()</code>`;
    if (!inside.length) return 'the heap allocator';
    return `${code(inside[0])}${call && call !== inside[0] ? ` during ${code(call)}` : ''}`;
  };

  // The way to the writer. `live` is 'board' if no chip is connected yet.
  const search = (live, of, at = 0, twice = false) => `<p><button data-writer="${of}" data-at="${at}">${live === 'board' ? 'Connect a board and identify' : 'Identify'} ${twice ? 'previous deallocation' : 'write origin'}</button></p><small>${live === 'board' ? 'This needs a board with the same build. It' : 'This'} resets the target and runs the app again, and works if the app does the same again at the same address.</small>`;

  // What a core dump file says about the heap. It has no writer, so it names the blocks to look at first.
  // A board with the same build can find the writer.
  const saved = ({ heap, text, by, tasks }, live) => {
    const { escape } = DebugWords;
    const inHeap = /^Crash:.*(tlsf|multi_heap|heap)/m.test(text);
    if (!heap) return inHeap ? '<small>The crash is in the heap, but this core dump does not have it. ESP-IDF saves it with CONFIG_ESP_COREDUMP_CAPTURE_DRAM.</small>' : '';
    const { broken, at, before, next, lost } = heap;
    if (!broken) return Crash.freedTwice.test(text) ? `${finding(null, /head != NULL/.test(text) ? 'The app freed an address where no block in use begins.' : 'A block was freed twice.', 'likely', refused)}<p>No other damage was found in the saved blocks. A core dump does not have the free ones. ${/head != NULL/.test(text) ? 'Usually the block was freed before, or the pointer was changed after <code>malloc</code>.' : 'The call stack shows the second free, not the first.'}</p></details>` : '';
    const nameOf = ({ owner, global }) => (global ? `<code>${escape(owner)}</code>` : blockOf(owner));
    if (broken === 'twice' || broken === 'freed') {
      const twice = broken === 'twice';
      return finding(twice ? null : by, twice ? 'A block was freed twice.' : 'A block was used after it was freed', 'likely', twice ? refused : 'The crash is in the allocator, and the core dump has no block in use at that place.', twice ? '' : elsewhere) + written(by, twice)
        + `<p>${twice ? `The block at ${hex(at + 4)} was freed again although it was free. The call stack shows the second free, not the first.` : `The app crashed in ${allocator(tasks)}, at the free memory that begins at ${hex(at + 4)}. Usually something wrote there after it was freed.`}</p>`
        + (next ? `<p><mark>Primary suspect</mark> <code>${escape(next)}</code> still points there.</p>` : '')
        + (live && !by ? search(live, 'heap', at, twice) : '') + '</details>';
    }
    const names = lost.map(escape).join(', ');
    const why = {
      guard: `The guard of a block was overwritten at ${hex(at)}.`,
      proved: `The blocks cannot be followed after ${hex(at)}, but the heap goes on. The memory of ${lost.length > 1 ? 'the tasks' : 'the task'} ${names} is there.`,
      stopped: heap.again ? `The app freed the block at ${hex(at + 4)}, but ESP-IDF found it free already or damaged. Either it was freed twice, or a block before it was written past its end.`
        : `The allocator found invalid heap metadata after ${hex(at)}, in ${allocator(tasks)}. Either a block before it was written past its end, or something wrote there after it was freed.`,
      likely: `The blocks end at ${hex(at)}, but ${names} ${lost.length > 1 ? 'point' : 'points'} to a place after that.`,
    }[broken];
    const first = before.find((one) => one.used);
    const rows = before.map((one) => `<li>${one === first ? '<mark>Primary suspect</mark> ' : ''}${nameOf(one)}, ${one.size.toLocaleString('en')} bytes at ${hex(one.address)}${one.used ? `, ${broken === 'guard' ? 'its guard was overwritten' : 'used up to its end'}` : ''}${one.text ? `. It has the text <code>${escape(one.text)}</code>` : ''}</li>`).join('');
    const known = { guard: ['confirmed', 'The guard or the size beside it has a wrong value in the core dump.'], proved: ['confirmed', 'A task lies after the last block that ESP-IDF could follow.'],
      stopped: ['likely', 'The crash is in the allocator, and the core dump has no block in use at that place.'], likely: ['likely', 'It can also be an old pointer to a block that was freed.'] }[broken];
    return `${finding(by, 'Heap corruption detected', ...known, elsewhere)}${written(by, Boolean(by?.earlier))}<p>${why}</p><h4>Preceding allocations, nearest first</h4><ol>${rows}</ol>`
      + (by ? '' : `<small>Usually one of them was written past its end. A core dump cannot identify the write itself.${next ? ` The block after that place belongs to ${escape(next)}. Something may also have written before its start.` : ''}</small>`)
      + (live && !by ? search(live, 'heap') : '')
      + '</details>';
  };

  // A task whose TCB was overwritten. Without the writer it names what lies before the TCB.
  const spoiled = (byOf, live) => ({ task, at, top, stack, end, text, ahead, before }) => {
    const { escape } = DebugWords;
    const by = byOf('task', at);
    const outside = top < stack || top > end;
    return `${finding(by, `The TCB of the task ${escape(task)} is damaged`, 'likely', 'Its values cannot be right for a task that is still there.', elsewhere)}${written(by)}<p>${outside ? `Its saved stack pointer is ${hex(top)}, but its stack is from ${hex(stack)} to ${hex(end)}.` : 'Its links in the lists of FreeRTOS do not lead back to it.'}</p>`
      + (text ? `<p>The TCB begins at ${hex(at)}. The text <code>${escape(text)}</code> lies over it${ahead ? ` and begins ${ahead} ${ahead === 1 ? 'byte' : 'bytes'} before it` : ''}.</p>` : '')
      + (before ? `<p><mark>Primary suspect</mark> <code>${escape(before.name)}</code> ${before.inside ? 'has this TCB in it' : 'lies just before the TCB'}.</p>` : '')
      + (by ? '' : `<small>The evidence is inconclusive, because the write was not recorded.</small>${live ? search(live, 'task', at) : ''}`) + '</details>';
  };

  // A function that returned to a wrong address, since its return address on the stack was overwritten.
  const smashed = ({ task, at, value }, by, live) => `${finding(by, `A return address on the stack of the task ${DebugWords.escape(task)} was overwritten.`, 'likely', 'The wrong address is still on the stack, where the function had saved its own.')}${written(by)}<p>A function returned to ${hex(value)}, where no code is. It read this address from its stack at ${hex(at)}.</p>${by ? '' : `<small>Usually a local variable of that function was written past its end.</small>${live ? search(live, 'return') : ''}`}</details>`;

  // The stack of each task, the one with the least left first, and a function that calls itself until its stack is full.
  const stacks = ({ stacks: all = [], tasks = [], text = '' }) => {
    const { escape } = DebugWords;
    const few = 128;
    const low = all.filter((one) => one.left < few).map((one) => escape(one.task));
    const crashed = /^Crash: .*stack/im.test(text) && tasks.find((one) => one.crashed);
    const counts = new Map();
    for (const { name } of crashed ? crashed.frames : []) if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
    const again = [...counts].filter(([, count]) => count >= 10);
    if (!all.length && !again.length) return '';
    const whole = (value) => value.toLocaleString('en');
    const rows = all.map(({ task, size, left }) => `<tr${left < few ? ' class="low"' : ''}><td>${escape(task)}</td><td>minimum free ${whole(left)} of ${whole(size)} bytes</td><td><span class="bar-of" style="width:${(100 * (size - left) / size).toFixed(1)}%"></span></td></tr>`).join('');
    return `<details class="reason${low.length || again.length ? '' : ' minor'}"${low.length || again.length ? ' open' : ''}><summary>${low.length ? `${DebugWords.sure('likely')}The stack of ${low.join(', ')} is almost or completely full.` : 'Task stack high-water marks'}</summary>`
      + again.map(([name, count]) => `<p><code>${escape(name)}()</code> is ${count} times in the calls of ${escape(crashed.name)}, so it calls itself.</p>`).join('')
      + (rows ? `<table class="stacks">${rows}</table><small>Counted from the fill pattern that FreeRTOS leaves in a new stack, so it is not what is free now. A large variable that was never written counts as free too, so a task can have less.</small>` : '') + '</details>';
  };

  // The queues, semaphores, mutexes and event groups of FreeRTOS. Those that a task waits for or holds come
  // first, each drawn with the tasks before and behind it.
  const objects = ({ objects: all = [], waits = [] }) => {
    if (!all.length) return '';
    const { escape } = DebugWords;
    const stuck = new Set(waits.flatMap(({ steps }) => steps.map((one) => one.at)));
    const named = (one) => (one.name ? `<code>${escape(one.name)}</code>` : hex(one.at));
    const many = (count, what) => `${count} ${what}${count === 1 ? '' : 's'}`;
    const task = ({ task: name, look }) => (look ? `<button data-look="${look.join()}">${escape(name ?? 'unknown task')}</button>` : `<span class="who">${escape(name ?? 'unknown task')}</span>`);
    const place = ({ name, file, line }) => (name ? ` in <code>${escape(name)}()</code>${file ? ` <small>${escape(file.split('/').at(-1))}:${line}</small>` : ''}` : '');
    const cells = (count, length, last = '') => (length <= 32 ? `<span class="slots${last}" aria-hidden="true">${Array.from({ length }, (_, index) => `<i${index < count ? ' class="on"' : ''}></i>`).join('')}</span>` : '');
    const bitsOf = (value) => Array.from({ length: 24 }, (_, bit) => bit).filter((bit) => value >>> bit & 1);
    const listed = (value) => bitsOf(value).join(', ') || 'none';
    const views = {
      queue: (one) => ({ what: `Queue${one.count === one.length ? ' full' : ''}, ${one.count} of ${many(one.length, 'item')}`, picture: cells(one.count, one.length, one.count === one.length ? ' full' : ''), sends: 'blocked on send', takes: 'blocked on receive' }),
      semaphore: (one) => ({ what: `Semaphore, ${one.length > 1 ? `count ${one.count}${one.length < 0x7fffffff ? ` of ${one.length}` : ''}` : one.count ? 'given' : 'not given'}`, picture: cells(one.count, one.length), takes: 'blocked on take' }),
      mutex: (one) => ({ what: `${one.recursive ? 'Recursive mutex' : 'Mutex'}, ${one.holder ? `held${one.recursive && one.times > 1 ? ` ${one.times} times` : ''}` : 'free'}`, picture: cells(one.holder ? 1 : 0, 1, stuck.has(one.at) ? ' full' : ''), takes: 'blocked on take' }),
      events: (one) => ({ what: `Event group, bits set ${listed(one.bits)}`, picture: `<span class="slots numbered" aria-hidden="true">${Array.from({ length: 24 }, (_, index) => 23 - index).map((bit) => `<i class="${one.bits >>> bit & 1 ? 'on' : ''}${one.receivers.some(({ bits }) => bits >>> bit & 1) ? ' wanted' : ''}">${bit}</i>`).join('')}</span>` }),
      spinlock: (one) => ({ what: `Spinlock, held by core ${one.core}`, picture: '' }),
    };
    const draw = (one) => {
      const { what, picture, sends, takes } = views[one.kind](one);
      const wants = ({ bits, all: every }) => `waits for ${bitsOf(bits).length === 1 ? 'bit' : every ? 'all of the bits' : 'one of the bits'} ${listed(bits)}`;
      const lacks = ({ bits, all: every }) => (every && bits & one.bits ? `. Still missing ${listed(bits & ~one.bits)}` : '');
      const says = [
        ...(one.holder ? [`Held by ${task(one.holder)}${one.holder.name ? `, now${place(one.holder)}` : ''}`] : []),
        ...one.senders.map((each) => `${task(each)} ${sends}${place(each)}`),
        ...one.receivers.map((each) => `${task(each)} ${takes ?? wants(each)}${place(each)}${lacks(each)}`)];
      const items = one.items?.length ? `<details><summary>${one.items.length < one.count ? `The first ${one.items.length} of ${one.count} items` : 'Queue contents'}, oldest first</summary><ol>${one.items.map((hexed) => {
        const bytes = hexed.match(/../g);
        const text = bytes.map((byte) => parseInt(byte, 16)).map((byte) => (byte >= 32 && byte < 127 ? String.fromCharCode(byte) : '.')).join('');
        return `<li><code>${bytes.join(' ')}${bytes.length < one.size ? ' …' : ''}</code> <code class="text">${escape(text)}</code></li>`;
      }).join('')}</ol></details>` : '';
      return `<li${stuck.has(one.at) ? ' class="stuck"' : ''}><p><b>${named(one)}</b> ${what}${one.kind === 'queue' ? `, ${many(one.size, 'byte')} each` : ''}</p>${picture}${says.map((line) => `<p>${line}</p>`).join('')}${items}</li>`;
    };
    const waited = (one) => stuck.has(one.at) || one.senders.length + one.receivers.length > 0;
    const busy = (one) => waited(one) || one.holder || one.kind === 'spinlock' || (one.kind === 'queue' && one.count > 0);
    const rank = (one) => (stuck.has(one.at) ? 0 : waited(one) ? 1 : busy(one) ? 2 : one.name ? 3 : 4);
    const sorted = all.toSorted((one, other) => rank(one) - rank(other));
    const quiet = sorted.filter((one) => !busy(one));
    return `<details class="reason minor"><summary>FreeRTOS objects</summary><ul class="objects">${sorted.filter(busy).map(draw).join('')}</ul>${quiet.length ? `<details><summary>${quiet.length} inactive ${quiet.length === 1 ? 'object' : 'objects'}</summary><ul class="objects">${quiet.map(draw).join('')}</ul></details>` : ''}</details>`;
  };

  // Tasks that wait for each other, each with the mutex that the next one holds.
  const waiting = ({ ends, steps }) => {
    const { escape } = DebugWords;
    const alone = steps.length === 1;
    const names = steps.map(({ task }) => escape(task));
    const rows = steps.map((one, index) => `<li>${names[index]} waits for ${one.mutex ? `<code>${escape(one.mutex)}</code>` : `the mutex at ${hex(one.at)}`}, which ${alone ? 'it holds itself' : `${names[(index + 1) % names.length]} holds`}${one.name ? `. <code>${escape(one.name)}()</code>${one.file ? ` <small>${escape(one.file.split('/').at(-1))}:${one.line}</small>` : ''}` : ''}</li>`).join('');
    const why = alone ? 'This also happens when an interrupt takes a mutex, since it waits in the name of the task that it stopped.' : 'They have to take the mutexes in the same order.';
    const title = `Deadlock. ${alone ? `The task ${names[0]} waits for itself.` : `The tasks ${names.slice(0, -1).join(', ')} and ${names.at(-1)} wait for each other.`}`;
    return `${ends ? finding(null, title, 'likely', 'A wait has a timeout, so it may end by itself.') : finding(null, title, 'confirmed', 'None of these waits has a timeout.')}<ol>${rows}</ol><small>${why}</small></details>`;
  };
  Crash.freedTwice = /block already marked as free|multi_heap_free multi_heap_poisoning\.c:\d+ \(head != NULL\)/;

  // In which task or interrupt some code ran.
  Crash.where = ({ task, core, interrupt }) => `${interrupt ? 'in an interrupt' : task ? `in the task <code>${DebugWords.escape(task)}</code>` : 'in code of no known task'}${core === null || core === undefined ? '' : ` on core ${core}`}`;

  // The crash in a UART log that has only the registers and the stack, or only why the chip restarted, and
  // the chip if the log names it.
  Crash.panicOf = (text) => {
    const lines = text.split('\n').map((one) => ({ text: one }));
    const found = Crash.find(lines);
    if (!found?.panic && !found?.signs) return null;
    const boot = lines.findLast((one) => /ESP-ROM:esp32/.test(one.text));
    return { ...found, chip: boot ? /ESP-ROM:(esp32[a-z]*\d*)/.exec(boot.text)[1] : null };
  };

  // `live` says that the reader can go on with a chip, and is 'board' if none is connected yet.
  Crash.draw = (report, live = false, traces = true) => {
    if (!report) return '';
    const { escape } = DebugWords;
    const { from, tool, text, info, core, trace, left, damage, by: writer, signs = {} } = report;
    const restarted = signs.reset ? `${Words.reset(signs.reset, live)}${signs.reset.later && from !== 'log' && from !== 'halt' ? '<p class="note">The crash below was printed before this reset and can have another cause.</p>' : ''}` : '';
    const unsaved = signs.unsaved ? Words.unsaved(signs.unsaved) : '';
    if (from === 'log') return `${restarted}${signs.watchdog ? Words.watchdog(signs.watchdog) : ''}${unsaved}`;
    const byOf = (what, tcb) => [writer ?? []].flat().find((one) => (one.of ?? 'heap') === what && one.tcb === tcb) ?? null;
    const by = byOf('heap');
    if (from === 'heap') return damaged(damage, by, live, true);
    const missing = left === null ? 'Tasks can be missing, because the lists of FreeRTOS could not be read.' : left ? `${left} ${left === 1 ? 'task is' : 'tasks are'} missing, because ${from === 'halt' ? '' : 'the crash broke the lists of FreeRTOS or '}the stack is not in the internal RAM.` : '';
    if (from === 'halt') return `${restarted}${unsaved}${(report.waits ?? []).map(waiting).join('')}${objects(report)}${stacks(report)}<p class="note">${report.waits ? '' : 'The app has not crashed, and no tasks wait for each other. '}Below is what each task was doing when the target was halted.${missing && ` ${missing}`}</p>`;
    const [what, more] = sources[from];
    const hint = trace === 'used' || trace === 'unused' ? '' : trace === 'open' ? 'The app was recording a hardware trace, but its end is not known. ESP-IDF finishes it for a debugger if the app is built with CONFIG_ESP_RISCV_TRACE_OPENOCD and CONFIG_ESP_DEBUG_OCDAWARE.' : from === 'chip' && !traces ? '' : more;
    const blind = ['file', 'dump'].includes(from) && !report.heap && !report.waits && /^Crash: Task watchdog/m.test(text) ? 'This core dump cannot show tasks that wait for each other. ESP-IDF saves what it needs with CONFIG_ESP_COREDUMP_CAPTURE_DRAM.' : '';
    const watchdog = report.watchdog ?? signs.watchdog;
    // A circle of tasks that wait says it all.
    const stuck = (report.waits ?? []).flatMap(({ steps }) => steps.map((one) => one.task));
    const explained = watchdog?.late?.every((one) => stuck.includes(one.task));
    // The tool names some faults twice, such as in Store access fault (store fault).
    const title = (/^Crash: (.+)$/m.exec(text)?.[1] ?? text.split('\n')[0]).replace(/^((\w+) access fault) \(\2 fault\)$/i, '$1');
    return `${restarted}${damage ? damaged(damage, by, live) : ['file', 'dump'].includes(from) ? saved({ ...report, by }, live) : ''}${(report.spoiled ?? []).map(spoiled(byOf, live)).join('')}${report.smashed ? smashed(report.smashed, byOf('return'), live) : ''}${(report.waits ?? []).map(waiting).join('')}${watchdog && !explained ? Words.watchdog(watchdog) : ''}${objects(report)}${stacks(report)}<details class="reason" open><summary>${escape(title)}</summary><small>From ${what}${trace === 'used' ? ' and the hardware trace' : ''}, by ${escape(tool)}.</small>${core ? ' <button data-core>Save core dump</button>' : ''}<pre>${ToolText.paint(text)}</pre>${info ? `<details><summary>${from === 'panic' ? 'Panic output with registers and stack' : 'Output of esp-coredump info'}</summary><pre>${ToolText.paint(info)}</pre></details>` : ''}${[missing, hint, blind].filter(Boolean).map((one) => `<small>${one}</small>`).join('')}</details>${unsaved}`;
  };
  Crash.sources = Object.keys(sources);

  // The tasks of a crash with their calls, and the code and the registers of the chosen one. The crashed
  // task also has what the hardware trace shows.
  const lastCalls = 'Last calls before the crash, newest first';
  Crash.look = (box, { tasks = [], functions = [], waits = [], watchdog }) => {
    const { escape } = DebugWords;
    box.hidden = !tasks.length;
    box.innerHTML = '';
    if (!tasks.length) return null;
    const isKnown = (one) => Number.isInteger(one);
    // Without code at the crash the callers in the core dump are a guess, and those in the trace are not.
    // The callers in the core dump can also be wrong behind code in the ROM.
    const hidden = (frames, trail) => isKnown(frames[0]?.at) && trail?.stack.some((one) => one.name && !frames.some(({ name }) => name === one.name));
    const placesOf = ({ frames, trail }) => [
      trail?.stack.length && !isKnown(frames[0]?.at) ? ['Call stack, from the hardware trace', [...frames.slice(0, 1).map((one) => ({ ...one, name: null })), ...trail.stack]] : ['Call stack', frames],
      ['Code to look at first', trail?.heap ?? []],
      ...(hidden(frames, trail) ? [['Call stack, from the hardware trace', trail.stack]] : []),
      ['Origin of the bad value', trail?.origin ?? []], [lastCalls, trail?.last ?? []]].filter(([, all]) => all.length);
    // A crash at an address without code starts where the bad address came from.
    const firstOf = (one) => {
      const all = placesOf(one).flatMap(([, places]) => places);
      if (one.trail?.heap?.length) return all.indexOf(one.trail.heap[0]);
      return isKnown(all[0]?.at) ? 0 : Math.max(0, all.indexOf([...one.trail?.origin ?? [], ...all].find((place) => isKnown(place.at))));
    };
    // The task that crashed in a deadlock is often another one, such as IDLE.
    const [stuck, call] = [...waits.flatMap(({ steps }) => steps), ...(watchdog?.late ?? [])].find((one) => one.look && tasks[one.look[0]]?.frames[one.look[1]])?.look ?? [];
    let task = tasks[stuck] ?? tasks.find((one) => one.crashed) ?? tasks[0];
    let chosen = tasks[stuck] ? Math.max(0, placesOf(task).flatMap(([, places]) => places).indexOf(task.frames[call])) : firstOf(task);
    box.innerHTML = `<details class="reason minor" open><summary>Tasks, call stacks and registers</summary><label>Task <select>${tasks.map((one, index) => `<option value="${index}"${one === task ? ' selected' : ''}>${escape(one.name)}${one.crashed ? ', crashed' : ''}</option>`).join('')}</select></label><div class="places"></div><p class="note"></p><div class="listing" tabindex="0" role="region" aria-label="The code of the chosen call"></div><h4>Registers</h4><div class="registers"></div></details>`;
    const part = (name) => box.querySelector(name);
    function draw() {
      const groups = placesOf(task);
      const call = groups.flatMap(([, places]) => places)[chosen];
      const code = functions.find((one) => one.address === call?.code);
      let index = 0;
      const open = part('.places details')?.open;
      part('.places').innerHTML = groups.map(([title, places]) => `${title === lastCalls ? `<details${open ? ' open' : ''}><summary>${title}</summary>` : groups.length > 1 ? `<h4>${title}</h4>` : ''}<div class="calls">${places.map((one) => `<button data-frame="${index}" aria-pressed="${index++ === chosen}">${escape(one.label ?? (one.name ? `${one.name}()` : hex(one.pc)))}${one.file ? ` <small>${escape(one.file.split('/').at(-1))}:${one.line}</small>` : ''}</button>`).join('')}</div>${title === lastCalls ? '</details>' : ''}`).join('');
      part('.note').textContent = call?.note ?? '';
      part('.listing').innerHTML = code && isKnown(call.at) ? DebugHart.code(code, call.at) : `<p>${isKnown(call?.code) ? 'This code is not shown, because the function is too long or the tasks have too many of them.' : call ? `The ELF file has no code at ${hex(call.pc)}. It can be in the ROM of the chip, or the app jumped to a wrong address.` : 'The calls of this task are not known.'}</p>`;
      DebugHart.centre(part('.listing'));
      part('.registers').innerHTML = task.registers.length ? DebugHart.registers(task.registers, () => ({ title: 'Register state at capture' })) : '<p>The core dump does not have them.</p>';
      for (const one of part('.registers').querySelectorAll('button')) one.disabled = true;
    }
    part('select').addEventListener('change', ({ target }) => {
      task = tasks[target.value];
      chosen = firstOf(task);
      draw();
    });
    part('.places').addEventListener('click', ({ target }) => {
      const button = target.closest('[data-frame]');
      if (!button) return;
      chosen = Number(button.dataset.frame);
      draw();
      part(`[data-frame="${chosen}"]`).focus();
    });
    draw();
    // Goes to a call of a task.
    return (index, call) => {
      if (!tasks[index]?.frames[call]) return;
      task = tasks[index];
      chosen = Math.max(0, placesOf(task).flatMap(([, places]) => places).indexOf(task.frames[call]));
      part('details').open = true;
      part('select').value = index;
      draw();
      box.scrollIntoView();
      part(`[data-frame="${chosen}"]`)?.focus();
    };
  };
}
if (typeof module !== 'undefined') module.exports = Crash;
