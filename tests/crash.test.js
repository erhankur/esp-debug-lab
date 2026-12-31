// Checks what the page finds in the text of an app that crashed, and how it shows the answer.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Crash = require('../web/crash.js');
const { chipOf, coreOf, ramCore, traceOf } = require('../server/crash.js');
const { jump } = require('../server/rom.js');
const { follow, watch } = require('../server/writer.js');

const find = (text) => Crash.find(text.split('\n').map((one) => ({ t: 0, text: one })));
const start = '================= CORE DUMP START =================';
const end = '================= CORE DUMP END =================';
const panic = `\x1b[0;31mGuru Meditation Error: Core  0 panic'ed (Store access fault).\r

Core  0 register dump:
MEPC    : 0x4200e256  RA      : 0x4200e33a

Stack memory:
40812270: 0x42024e84 0x40812280
40812290: 0x00000000 0x00000000

ELF file SHA256: 9d9d44da7
`;

test('the core dump of the last crash is found', () => {
  assert.equal(find('I (31) app: fine'), null);
  assert.deepEqual(find(`${panic}${start}\r\nQUJD\r\nI (3) other: line\nREU=\n${end}\nRebooting`), { dump: 'QUJD\nREU=' });
  // A crash after that one has only its registers so far.
  assert.equal(find(`${start}\nQUJD\n${end}\n${panic}${start}\nREVG`).printed, '9d9d44da7');
});

test('without a core dump the registers and the stack are taken', () => {
  const found = find(`old\n${panic}Rebooting...`);
  assert.match(found.panic, /^Core  0 register dump:\nMEPC.*0x00000000 0x00000000\n$/s);
  assert.equal(found.printed, '9d9d44da7');
});

test('of two cores the one that crashed counts, and a reason belongs to its own crash', () => {
  const [head, more] = panic.split('\r\n\n');
  const [first, sha] = more.split('\nELF');
  const other = first.replace('Core  0', 'Core  1').replace('0x4200e256', '0x42001111');
  const found = find(`${head}\n${first}\n${other}\nELF${sha}Rebooting...`);
  assert.match(found.panic, /^Core  0 register dump:\nMEPC    : 0x4200e256(?!.*Core  1).*0x00000000\n$/s);
  assert.deepEqual([found.printed, found.reason], ['9d9d44da7', "Guru Meditation Error: Core  0 panic'ed (Store access fault)."]);
  for (const between of ['Rebooting...', 'ESP-ROM:esp32p4']) {
    const next = find(`${head}\n${first}\n${between}\n${other}`);
    assert.deepEqual([/^Core  1/.test(next.panic), next.reason], [true, undefined], 'another crash without a reason');
  }
  assert.equal(find(`${head}\n${first}\n${first}`).reason, undefined, 'the same core twice are two crashes');
});

test('a crash that a debugger stopped has neither, also after an older one', () => {
  const stopped = "Guru Meditation Error: Core  0 panic'ed (Illegal instruction).\nSetting breakpoint at 0x4200e256, disabling global interrupts, and returning...";
  assert.deepEqual(find(stopped), {});
  assert.deepEqual(find(`${panic}${start}\nQUJD\n${end}\n${stopped}`), {});
  assert.deepEqual(find(`${panic}\n${stopped}`), {});
});

test('the answer says what the hardware trace did, and the core dump is folded', () => {
  global.DebugWords = { ...require('../web/debug-words.js'), escape: (text) => text.replaceAll('<', '&lt;') };
  global.ToolText = { paint: global.DebugWords.escape };
  const draw = (more) => Crash.draw({ from: 'chip', tool: 'esp-coredump', text: 'Crash: abort', ...more });
  assert.match(draw({ trace: 'none' }), /Capture an instruction trace/);
  assert.match(draw({ trace: 'open' }), /CONFIG_ESP_RISCV_TRACE_OPENOCD/);
  assert.match(draw({ left: 2 }), /2 tasks are missing/);
  assert.match(draw({ left: null }), /lists of FreeRTOS could not be read/);
  assert.doesNotMatch(draw({ left: 0 }), /tasks? (is|are) missing|could not be read/);
  assert.match(draw({ trace: 'used' }), /and the hardware trace, by/);
  // The tool says itself why it could not use one.
  for (const trace of ['used', 'unused']) assert.doesNotMatch(draw({ trace }), /would say more|CONFIG/);
  assert.match(draw({ info: 'Tasks, <1>' }), /<details><summary>Output of esp-coredump info<\/summary><pre>Tasks, &lt;1>/);
  assert.doesNotMatch(draw({ info: '' }), /Core dump/);
});

test('a log with only the registers and the stack of a crash is found, also with other lines in it', () => {
  const log = `ESP-ROM:esp32c5-eco3-20250704\n${panic}`.replace('MEPC', '0x4200e256: app_main at main.c:3\n--- 0x4200e256: app_main\nMEPC').split('\n').map((one) => `2026-12-29 10:11:12 ${one}`).join('\n');
  const found = Crash.panicOf(log);
  assert.deepEqual(found, { panic: Crash.panicOf(panic).panic, printed: '9d9d44da7', reason: "Guru Meditation Error: Core  0 panic'ed (Store access fault).", chip: 'esp32c5' });
  assert.doesNotMatch(found.panic, /main/);
  assert.equal(Crash.panicOf(panic).chip, null);
  assert.equal(Crash.panicOf('Info : [esp32c5] Examined'), null);
  assert.equal(Crash.panicOf(`${panic}${start}\nQUJD\n${end}`), null, 'its core dump says more');
});

test('a hardware trace counts only if the panic froze it and all of it is in the RAM', () => {
  const address = 0x40800000;
  const symbols = [{ name: 'g_esp_riscv_trace_snapshot', address, size: 32 }];
  const made = (change = () => {}, core = 0) => {
    const ram = Buffer.alloc(0x1000);
    ram.write('RVTS', 0, 'latin1');
    for (const [at, value] of [[4, 6], [8, address + 0x40], [12, address + 0xc0], [16, address + 0xe0], [20, 0x660017]]) ram.writeUInt32LE(value, at);
    Buffer.from([1, 0, 32, 36, 2, 2, 32, 28]).copy(ram, 24);
    for (const index of [0, 1]) {
      const at = 0x40 + index * 36;
      for (const [more, value] of [[0, address + 0x400 + index * 0x200], [4, 0x200], [8, 0x80], [12, 128]]) ram.writeUInt32LE(value, at + more);
      Buffer.from([index, 4, 2, 200, 1, 2, 0, 1, 1]).copy(ram, at + 24);
    }
    change(ram);
    return traceOf({ ram, address, core }, symbols);
  };
  const { note, buffers } = made();
  assert.deepEqual(buffers, [{ address: address + 0x400, size: 0x200 }, { address: address + 0x600, size: 0x200 }]);
  assert.deepEqual([note.length, note[14], note[15], note[16], note[17]], [80 + 2 * 44, 80, 44, 2, 2]);
  // Core, state, modes, whether the end is known, then the part of the file, the buffer and the end.
  assert.equal(note.toString('hex', 80 + 44, 80 + 88), '01040' + '2c80102' + '0001010000' + '00' + '03000000' + '00068040' + '00020000' + '00020000' + '80000000' + '80000000' + '00000000' + '00000000');
  assert.deepEqual(made((ram) => { ram[0x40 + 25] = 2; }), { open: true });
  // The other core can be left out, the crashed one cannot.
  assert.equal(made((ram) => { ram[0x64 + 25] = 3; }).buffers.length, 1);
  const wrong = { stopped: [0x40 + 25, 3], end: [0x40 + 31, 0], position: [0x40 + 9, 0x10], size: [0x40 + 5, 0x20], place: [0x40 + 2, 0], cores: [28, 200], magic: [0, 0], version: [24, 2], reason: [29, 1], writing: [4, 7], twice: [0x64 + 24, 0] };
  for (const [name, [at, value]] of Object.entries(wrong)) assert.equal(made((ram) => { ram[at] = value; }), null, name);
  assert.equal(made(undefined, 2), null);
  assert.equal(traceOf({ ram: Buffer.alloc(16), address, core: 0 }, symbols), null);
  assert.equal(traceOf({ ram: Buffer.alloc(64), address, core: 0 }, []), null);
});

test('a task gets the registers that belong to it, or it counts as missing', () => {
  const base = 0x2f000000;
  const [first, second, third] = [0x3000, 0x3100, 0x3200].map((at) => base + at);
  const symbols = [['g_exc_frames', 0x100, 8], ['pxCurrentTCBs', 0x110, 8], ['port_uxInterruptNesting', 0x120, 8], ['g_twdt_isr', 0x130, 1]].map(([name, at, size]) => ({ name, address: base + at, size }));
  const task = (at, top) => ({ task: at, size: 100, top: base + top, stack: base + (top & 0xf000), end: base + (top & 0xf000) + 0x800 });
  const both = [task(first, 0x2000), task(second, 0x4000)];
  const live = Buffer.alloc(128);
  live.writeUInt32LE(0x11, 0);
  const made = (memory, { sp = 0x4080, tasks = both, total = tasks.length, core = 0, known = symbols, registers = live, trace = null } = {}) => {
    const ram = Buffer.alloc(0x10000);
    // The registers that the crash, the last switch and the panic handler of the other core saved.
    for (const [at, value] of Object.entries({ 0x110: first, 0x114: second, 0x2000: 0xc0, 0x4000: 0x22, 0x4200: 0x33, 0x5700: 0x44, 0x57f0: 0x55, ...memory })) ram.writeUInt32LE(value, Number(at));
    live.writeUInt32LE(base + sp, 8);
    const answer = coreOf({ chip: 'esp32s31', ram, address: base, frame: base + 0x2000, core, live: [null, registers] }, known, null, trace, { tasks, total });
    const file = answer.core;
    const parts = Array.from({ length: file.readUInt16LE(44) }, (_, index) => file.readUInt32LE(52 + index * 32 + 8));
    const pcs = [];
    for (let at = file.readUInt32LE(52 + 4); file.readUInt32LE(at + 4) === 204; at += 224) pcs.push(file.readUInt32LE(at + 20 + 72));
    return { left: answer.left, pcs, parts };
  };
  const seen = (...given) => { const { left, pcs } = made(...given); return [left, ...pcs]; };
  assert.deepEqual(seen({}), [0, 0xc0, 0x11], 'the second core runs its task');
  assert.deepEqual(seen({ 0x124: 1 }), [0, 0xc0, 0x22], 'an interrupt runs there');
  assert.deepEqual(seen({ 0x124: 1, 0x104: base + 0x7000 }), [0, 0xc0, 0x22], 'an interrupt crashed there');
  assert.deepEqual(seen({ 0x104: base + 0x4200 }), [0, 0xc0, 0x33], 'the task crashed there');
  assert.deepEqual(seen({ 0x104: base + 0x4200 }, { sp: 0x4300 }), [0, 0xc0, 0x11], 'that crash is over');
  assert.deepEqual(seen({}, { registers: null }), [1, 0xc0], 'nobody knows its registers');
  // A stack pointer with too little stack above it, and a good one.
  assert.deepEqual(seen({}, { tasks: [...both, task(third, 0x57f0)] }), [1, 0xc0, 0x11]);
  assert.deepEqual(seen({}, { tasks: [...both, task(third, 0x5700)] }), [0, 0xc0, 0x11, 0x44]);
  assert.deepEqual(seen({}, { total: 1 }), [null, 0xc0, 0x11], 'FreeRTOS cannot have fewer tasks than its lists');
  assert.deepEqual(seen({}, { tasks: [], total: 9 }), [8, 0xc0]);
  // The watchdog is an interrupt, but its crash is that of the task, which keeps its stack.
  assert.equal(made({ 0x120: 1 }).parts.includes(base + 0x2000), false);
  assert.equal(made({ 0x120: 1, 0x130: 1 }).parts.includes(base + 0x2000), true);
  assert.throws(() => made({}, { core: 1, known: symbols.map((one) => ({ ...one, size: 4 })) }), /before its first task/);
  assert.equal(made({}, { trace: { note: Buffer.alloc(8), buffers: [{ address: base + 0x7000, size: 256 }] } }).parts[2], base + 0x7000, 'the trace says that its buffer is the third part');
});

test('a core dump is known in every form in which ESP-IDF gives it', () => {
  const core = ramCore({ chip: 'esp32c5', ram: Buffer.alloc(64), address: 0x40800000 }, { revision: 102 });
  const raw = Buffer.concat([Buffer.alloc(12), core, Buffer.alloc(100, 255)]);
  raw.writeUInt32LE(23 * 65536 + 0x104, 4);
  const lines = [raw.subarray(0, 12), raw.subarray(12, 65), raw.subarray(65)].map((one) => one.toString('base64')).join('\r\n');
  const text = (one) => new TextEncoder().encode(one);
  for (const [form, file, bytes] of [['ELF', core, core], ['flash', raw, raw], ['base64', text(lines), raw], ['base64 of all', text(raw.toString('base64')), raw],
    ['log', text(`I (1) app: hello\n====== CORE DUMP START ======\n${lines}\n====== CORE DUMP END ======\nCPU halted.\n`), raw]]) {
    const found = Buffer.from(Crash.dumpOf(new Uint8Array(file)));
    assert.ok(found.equals(bytes), form);
    assert.equal(chipOf(found), 'esp32c5', form);
  }
  // The form without an ELF file, of older versions of ESP-IDF.
  const binary = Buffer.alloc(200, 255);
  binary.writeUInt32LE(100, 0);
  binary.writeUInt32LE(23 * 65536 + 3, 4);
  assert.equal(Crash.dumpOf(binary), binary);
  assert.equal(chipOf(binary), 'esp32c5');
  const app = Buffer.from(core);
  app[16] = 2;
  assert.equal(Crash.dumpOf(app), 'app');
  for (const other of ['', 'Info : 1 a log\n', 'QUJD', '=']) assert.equal(Crash.dumpOf(text(other)), null, other);
  raw.writeUInt32LE(9 * 65536 + 0x104, 4);
  assert.equal(chipOf(raw), null, 'the ESP32-S3 is an Xtensa chip');
  assert.equal(chipOf(core.subarray(0, 200)), null);
});

test('damage of the heap comes before the crash, and names are only text', () => {
  const damage = { kind: 'size', at: 0x40801010, text: '<i>long</i>', block: { address: 0x40801000, size: 16, name: 's_<b>x</b>', owner: null } };
  const by = { calls: ['strcpy()', 'copy() at main/a.c:2'], source: { file: 'main/a.c', line: 2, from: 1, lines: ['{', 'a<b;'] }, core: 0, task: '<u>t</u>' };
  const draw = (more, live) => Crash.draw({ from: 'chip', tool: 'esp-coredump', text: 'Crash: abort', damage, ...more }, live);
  assert.match(draw({}, true), /header after <code>s_&lt;b>x.*16 bytes at 0x40801000.*&lt;i>long.*data-writer="heap".*<summary>abort</s);
  assert.doesNotMatch(draw({}), /<button data-(writer|heap)/, 'a saved crash has no chip to search on');
  const head = (at) => draw({ damage: { ...damage, kind: 'head', at } });
  assert.match(head(damage.block.address), /The leading guard of/);
  assert.match(head(damage.block.address + 4), /The size that the heap keeps in front of/, 'an intact guard is blamed');
  const found = draw({ by }, true);
  assert.match(found, /Corrupting write by copy\(\) at main\/a\.c:2.*task <code>&lt;u>t.*<mark> +2 +a&lt;b;<\/mark>.*Show the block/s);
  assert.doesNotMatch(found, /<[iu]>/);
});

test('the search goes on until a write that is wanted, or until the app stops', async () => {
  // Each stop of the chip has its reason and the word before and after the step.
  const run = async (stops) => {
    let at = 0;
    const esp = {
      ask: (work) => work(), within: (one) => one, collect() {}, async lookForPoints() {}, ran: false,
      look: async () => ({ running: false, core: 1, pc: at }),
      around: async () => ({ live: [null, `registers ${at}`] }),
      send: async (text) => {
        const [reason, was, now] = stops[at];
        if (text.includes('resume')) at++;
        if (text.includes('debug_reason')) return `0 ${reason}`;
        return text.includes('step') ? `0 [core] Target halted, PC=0x40800DBE\n\n${now}` : `0 ${was}`;
      },
    };
    return follow(esp, 0x40801010, ({ was, now }) => was !== now);
  };
  assert.deepEqual(await run([['watchpoint', '0x30', '0x30'], ['watchpoint', '0x30', '0x31']]), { writes: 2, hit: { registers: 'registers 1', core: 1, pc: 1, was: 0x30, now: 0x31 } });
  assert.equal((await run([['single-step'], ['watchpoint', '0x30', '0x31']])).writes, 1, 'it goes on behind the last write');
  assert.deepEqual(await run([['watchpoint', '0x30', '0x30'], ['breakpoint']]), { writes: 1, stopped: true }, 'the crash came first');
});

test('a watch that cannot begin leaves the chip as it was', async () => {
  const run = async ({ running, watched = 0, fails = 'none', bad = null }) => {
    const sent = [];
    const esp = {
      ask: (work) => work(), within: (one) => one, collect() {}, lookForPoints: async () => ({ watched }), look: async () => ({ running }),
      points: { list: [{}] }, anew: () => ({ off: 'off', on: 'on', mine: [], soft: 1 }),
      send: async (text) => { sent.push(/\{\[catch \{(.*)\} said\]\} \{ error/.exec(text)[1]); return text.includes(fails) ? '1 no' : `0 ${text.includes('{set lab_bad}') ? bad : ''}`; },
    };
    return [await watch(esp, 0x40801010, { reset: bad !== null }).then(() => 'on', (error) => error.message), sent.at(-1)];
  };
  assert.match((await run({ running: true, fails: 'lab_bad' }))[0], /^on$/, 'only a reset sets that variable');
  assert.match((await run({ running: true, bad: 0 }))[0], /^on$/);
  const [said, last] = await run({ running: true, bad: 1 });
  assert.match(said, /stays halted/);
  assert.equal(last, 'set lab_bad', 'the app must not run with damaged code');
  assert.equal((await run({ running: true, fails: ' w;' }))[1], 'resume');
  assert.match((await run({ running: false, fails: ' w;' }))[1], /^wp /);
  assert.deepEqual(await run({ running: true, watched: 1 }), ['Remove the watchpoint that is set, such as with rwp, then start again.', undefined]);
});

test('the table at the start of the ROM says where its functions are', () => {
  // The words for strlen, strstr and bzero of an ESP32-C5 v1.0.
  assert.deepEqual([jump(0x07d3906f, 0x400004d8), jump(0x2c33906f, 0x400004dc), jump(0x17f3706f, 0x400004e0)], [0x40039d54, 0x40039f9e, 0x40037e5e]);
  assert.deepEqual([jump(0xffdff06f, 0x40000010), jump(0x00000013, 0x40000010)], [0x4000000c, null]);
});

test('a block that was freed twice shows who freed it before', () => {
  const by = { calls: ['tlsf_free()', 'free() at components/esp_libc/src/heap.c:34', 'work() at main/a.c:5'], source: null, core: 0, task: 'one', earlier: [{ calls: ['release() at main/a.c:9'], core: 1, task: 'two' }] };
  const page = Crash.draw({ from: 'heap', by, damage: { kind: 'twice', at: 1, text: null, block: { address: 0x40801000, size: 16, name: null, owner: null } } }, true);
  assert.match(Crash.draw({ from: 'heap', damage: { kind: 'list', at: 0x40801000, text: null, block: null } }, true), /list of free blocks at 0x40801000.*data-writer="heap"/);
  assert.doesNotMatch(Crash.draw({ from: 'heap', by: { ...by, earlier: undefined }, damage: { kind: 'twice', at: 1, text: null, block: { address: 0x40801000, size: 16, name: null, owner: null } } }), /Confirmed/);
  assert.match(page, />Likely<.*freed twice.*>Likely<\/span> Previously freed by work\(\) at main\/a\.c:5.*<li>release\(\) at main\/a\.c:9, in the task <code>two<\/code> on core 1/s);
});

test('the heap of a core dump file is a hint, and a crash in the heap says when it is missing', () => {
  const draw = (heap, text = 'Crash: assert failed: tlsf_free (block already marked as free)', tasks = []) => Crash.draw({ from: 'file', tool: 'esp-coredump', text, tasks, ...(heap && { heap }) });
  const block = { address: 0x40801000, size: 16, owner: 's_<b>x</b>', global: true, used: true, text: '<i>' };
  const broken = { broken: 'proved', at: 0x40801010, before: [{ ...block, owner: null, global: false, used: false, text: null }, block], next: 'other', lost: ['radio'] };
  assert.match(draw(broken), />Confirmed<.*Heap corruption detected.*after 0x40801010.*the task radio is there.*<li>a heap block without a known owner.*<li><mark>Primary suspect<\/mark> <code>s_&lt;b>x.*used up to its end.*cannot identify the write/s);
  assert.doesNotMatch(draw(broken), /<[bi]>/);
  assert.match(draw({ ...broken, broken: 'likely' }), />Likely<.*Heap corruption detected.*old pointer/s);
  assert.match(draw({ ...broken, broken: 'stopped', lost: [] }), />Likely<.*Heap corruption detected.*invalid heap metadata after 0x40801010, in the heap allocator\..*Primary suspect/s);
  // The function comes from the calls, and not from the name of a file in the text.
  const calls = (...names) => [{ name: 'one', crashed: true, registers: [], frames: names.map((name) => ({ name, file: /^block/.test(name) ? 'components/heap/tlsf/tlsf_block_functions.h' : null })) }];
  const within = (...names) => /after 0x40801010, in (.*?)\. Either/.exec(draw({ ...broken, broken: 'stopped', lost: [] }, 'tlsf_block_functions.h:171', calls(...names)))[1].replace(/<\/?code>/g, '');
  assert.equal(within('block_link_next', 'tlsf_free', 'free', 'work'), 'block_link_next() during free()');
  assert.equal(within('panic_abort', 'tlsf_malloc', 'heap_caps_malloc', 'malloc', 'work'), 'tlsf_malloc() during malloc()');
  assert.equal(within('work'), 'the heap allocator');
  assert.match(draw({ ...broken, broken: 'freed' }), />Likely<.*used after it was freed.*begins at 0x40801014.*<code>other<\/code> still points there/s);
  assert.match(Crash.draw({ from: 'file', tool: 'esp-coredump', text: 'Crash: abort', heap: { ...broken, broken: 'twice', next: null } }, true), /freed twice.*0x40801014 was freed again.*>Identify previous deallocation/s);
  const live = (more) => Crash.draw({ from: 'file', tool: 'esp-coredump', text: 'Crash: abort', heap: broken, ...more }, true);
  assert.doesNotMatch(draw(broken), /data-writer/, 'a saved session has no core dump file to search with');
  assert.match(Crash.draw({ from: 'file', tool: 'esp-coredump', text: 'Crash: abort', heap: broken }, 'board'), />Connect a board and identify.*needs a board with the same build/s);
  assert.match(live(), /data-writer="heap"[^>]*>Identify write origin.*This resets the target/s);
  assert.match(live({ by: { calls: ['copy() at main/a.c:2'], source: null, core: 0, task: 'one' } }), /^(?!.*data-writer|.*Likely).*>Confirmed<.*Corrupting write by copy\(\) at main\/a\.c:2.*Captured by a hardware watchpoint.*Primary suspect/s);
  const whole = { broken: null, at: null, before: [], next: null, lost: [] };
  assert.match(draw(whole), /freed twice/);
  assert.match(draw(whole, 'Crash: assert failed: multi_heap_free multi_heap_poisoning.c:277 (head != NULL)'), /^(?!.*freed twice).*no block in use begins/s);
  assert.doesNotMatch(draw(whole, 'Crash: Load access fault'), /freed twice|damaged/);
  assert.match(draw(null), /CAPTURE_DRAM/);
  assert.doesNotMatch(draw(null, 'Crash: Load access fault'), /CAPTURE_DRAM/);
});

test('a chip that was halted without a crash shows its tasks, or why they hang', () => {
  const draw = (more) => Crash.draw({ from: 'halt', tool: 'x', left: 0, tasks: [], ...more }, true);
  assert.match(draw(), /has not crashed, and no tasks wait for each other/);
  const steps = [{ task: 'one', mutex: 's_bus', at: 1, name: 'show', file: 'a.c', line: 2, look: null }];
  assert.match(draw({ waits: [{ ends: false, steps }], left: 1 }), /^<details.*Deadlock.*1 task is missing, because the stack/s);
  assert.doesNotMatch(draw({ waits: [{ ends: false, steps }] }), /not crashed/);
});
