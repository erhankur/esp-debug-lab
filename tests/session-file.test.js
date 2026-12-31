// Checks that a saved session comes back as it was, and that nothing harmful comes in with one.
'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const SessionFile = require('../web/session-file.js');
const Zip = require('../web/zip.js');
const EspSignals = require('../web/esp-signals.js');
const EspTime = require('../web/esp-time.js');
const { Traffic } = require('../web/esp-traffic.js');
const { batch, readMemory, readRegister } = require('./esp/adapter.js');

const record = (command, scans, more) => ({ command, kind: 'timing', level: 2, time: 5000, failed: false, output: [], speed: 24000, polls: { looks: 2, trips: 3 }, from: 'v0.12', ...Object.assign(new Traffic({ lead: 1 }), { selected: 'dmi' }).take(batch(scans.flat())), ...more });
const session = () => {
  const recordings = [
    record('halt', [readRegister(0x301), readRegister(0x7b0)]),
    record('mdw 0x0', [readMemory(0, 3)], { failed: true, output: [{ level: 'Error', text: 'Failed to read <memory> & "more"' }] }),
  ];
  return {
    about: { chip: 'ESP32-C5', openocd: 'v0.12', saved: '2026-12-26T20:00:00.000Z' }, recordings,
    lines: [{ command: 'targets', failed: false, output: [{ level: '', text: 'esp32c5' }], recording: null }, ...recordings.map((one) => ({ ...one, recording: one, element: 'not saved' }))],
    log: ['Info : <one>', '', 'Error: two'], uart: [{ t: 1766779200000, text: 'I (12) app: ü\r' }],
  };
};
const plain = (value) => JSON.parse(JSON.stringify(value));
// The files of a session with one of them changed.
const changed = async (file, change) => {
  const read = await Zip.read(await SessionFile.pack(session()), 1e9);
  const text = async (name) => new TextDecoder().decode(await read(name));
  const names = JSON.parse(await text('manifest.json')).files.map((one) => one.path);
  const files = await Promise.all(['manifest.json', ...names].map(async (name) => ({ path: name, content: await text(name) })));
  const found = files.find((one) => one.path.startsWith(file));
  const value = JSON.parse(found.content);
  change(value);
  found.content = JSON.stringify(value);
  return SessionFile.read(await Zip.write(files));
};

test('a session comes back as it was', async () => {
  const one = session();
  const back = await SessionFile.read(await SessionFile.pack(one));
  assert.deepEqual([back.about, back.log, back.uart, back.others], [one.about, one.log, one.uart, []]);
  assert.deepEqual(back.recordings, plain(one.recordings));
  assert.deepEqual(back.lines.map(({ command, recording }) => [command, back.recordings.indexOf(recording)]), [['targets', -1], ['halt', 0], ['mdw 0x0', 1]]);
});

test('only the words of the serial port come back from a file', async () => {
  const file = { ...session(), uart: [{ t: 1, text: 'one', command: 'x', mark: 9 }] };
  assert.deepEqual((await SessionFile.read(await SessionFile.pack(file))).uart, [{ t: 1, text: 'one' }]);
});

test('a core dump from a file is saved without any traffic', async () => {
  const crash = { from: 'file', tool: 'esp-coredump 1.19.0', text: 'Crash: <one>', info: '', trace: null, core: new Uint8Array([1, 2]),
    heap: { broken: 'proved', at: 32, before: [{ address: 16, size: 16, owner: 's_name', global: true, used: true, text: null }], next: null, lost: ['main'] },
    waits: [{ ends: false, steps: [{ task: 'main', mutex: null, at: 16, name: 'work', file: 'a.c', line: 2, look: [0, 1] }] }],
    stacks: [{ task: 'main', size: 8, left: 4 }],
    signs: { reset: { kind: 'cut', name: 'RTC_WDT_SYS', times: 1, pcs: ['0x40800102'] }, unsaved: { kind: 'space', size: 64 }, watchdog: { kind: 'task', late: [{ task: 'main', own: 0 }], running: [{ task: 'IDLE', core: 0 }] } },
    watchdog: { kind: 'interrupt', inside: 'critical', running: [{ task: 'main', core: 0, priority: 1, own: null, state: 'running', name: 'work', file: 'a.c', line: 2, look: [0, 1] }] },
    spoiled: [{ task: 'main', at: 16, top: 1, stack: 2, end: 3, text: null, ahead: 0, before: { name: 's_name', address: 8, inside: false } }],
    tasks: [{ name: 'main', crashed: true, trail: { origin: [{ pc: 8, note: 'read' }], stack: [], last: [], heap: [{ pc: 8 }] }, registers: [{ name: 'pc', value: 0xffffffff }], frames: [{ pc: 4, name: null, file: null, line: null }, { pc: 8, name: 'work', file: 'a.c', line: 2, code: 6, at: 6 }] }],
    functions: [{ name: 'work', address: 6, code: [{ address: 6, word: '0001', text: 'nop', file: '/a.c', line: 2 }], sources: [{ file: '/a.c', name: 'a.c', text: '\n<b>' }] }] };
  const save = async (one) => SessionFile.read(await SessionFile.pack({ ...session(), recordings: [], lines: [], crash: one }));
  assert.deepEqual((await save(crash)).crash, crash);
  const log = { from: 'log', signs: crash.signs };
  assert.deepEqual((await save(log)).crash, log);
  await assert.rejects(save(null), /damaged/);
  await assert.rejects(save({ from: 'log' }), /damaged/);
  const { tasks: [task], functions: [work] } = crash;
  for (const wrong of [{ waits: [{ ends: false, steps: [{ task: 'main', at: 1, look: ['<b>', 0] }] }] }, { stacks: [{ task: 'main', size: 8, left: 9 }] }, { signs: { reset: { kind: '<b>', name: 'x', times: 1, pcs: [] } } }, { signs: { unsaved: { kind: 'space', size: '<b>' } } },
    { watchdog: { ...crash.watchdog, inside: '<b>' } }, { watchdog: { ...crash.watchdog, running: [] } }, { watchdog: { ...crash.signs.watchdog, late: [{ task: 'main', ticks: '<b>' }] } }, { spoiled: [{ ...crash.spoiled[0], ahead: '<b>' }] }, { heap: { ...crash.heap, broken: '<b>' } }, { heap: { ...crash.heap, at: null } }, { heap: { ...crash.heap, before: [{ address: 16 }] } }, { tasks: [{ ...task, name: 1 }] }, { tasks: [{ ...task, registers: [{ name: 'pc', value: '<b>' }] }] }, { tasks: [{ ...task, frames: [{ pc: '1' }] }] }, { tasks: [{ ...task, trail: { origin: [{ pc: 8, note: 1 }], stack: [], last: [] } }] }, { tasks: [{ ...task, trail: {} }] },
    { functions: [{ ...work, code: [] }] }, { functions: [{ ...work, code: [{ ...work.code[0], word: 7 }] }] }, { functions: [{ ...work, sources: [{ file: 'a' }] }] }]) {
    await assert.rejects(save({ ...crash, ...wrong }), /damaged/, JSON.stringify(wrong));
  }
});

test('why the app crashed is saved with it', async () => {
  const crash = { from: 'chip', tool: 'esp-coredump 1.19.0', text: 'Crash: <one>', info: 'Tasks', trace: 'used', left: 2 };
  const file = { ...session(), crash };
  file.lines[0].at = 1700000000000;
  const back = await SessionFile.read(await SessionFile.pack(file));
  assert.deepEqual([back.crash, back.lines[0].at], [crash, 1700000000000]);
  assert.equal((await SessionFile.read(await SessionFile.pack({ ...file, crash: { ...crash, left: null } }))).crash.left, null);
  const smashed = { task: 'one', at: 4, value: 5 };
  const queue = { kind: 'queue', at: 4, name: null, count: 1, length: 2, size: 2, items: ['0a0b'], senders: [], receivers: [{ task: '<b>', name: null, file: null, line: null, look: [0, 1] }] };
  for (const wrong of [{ kind: 'constructor' }, { items: ['<b>'] }, { count: '<b>' }, { receivers: [{ look: ['<b>', 1] }] }, { senders: undefined }]) await assert.rejects(SessionFile.pack({ ...file, crash: { ...crash, objects: [{ ...queue, ...wrong }] } }).then(SessionFile.read), /damaged/);
  for (const good of [{ from: 'halt', tool: 'x' }, { ...crash, smashed }, { ...crash, objects: [queue] }]) assert.deepEqual((await SessionFile.read(await SessionFile.pack({ ...file, crash: good }))).crash, good);
  await assert.rejects(SessionFile.pack({ ...file, crash: { ...crash, smashed: { ...smashed, value: '<b>' } } }).then(SessionFile.read), /damaged/);
  const core = new Uint8Array([127, 69, 76, 70, 0, 255]);
  const saved = await SessionFile.pack({ ...file, crash: { ...crash, core } });
  assert.deepEqual([...(await SessionFile.read(saved)).crash.core], [...core]);
  assert.deepEqual([...await (await Zip.read(saved, 1e9))('coredump.elf')], [...core], 'other programs can use it');
  assert.equal((await SessionFile.read(await SessionFile.pack(session()))).crash, null);
  for (const wrong of [{ from: 'constructor' }, { text: 5 }, { info: 5 }, { left: -1 }, { trace: 'constructor' }]) await assert.rejects(SessionFile.pack({ ...file, crash: { ...crash, ...wrong } }).then(SessionFile.read), /damaged/);
});

test('the samples of the cache counters are saved with it', async () => {
  const sample = (at, more) => ({ at, took: 2.5, values: [at, 0, 0, 1, 0, 0, 0, 0, 0, 2 ** 32 - 1], ...more });
  const cache = { target: 'esp32c5', own: true, units: [0, 1], samples: [sample(1), sample(2, { gap: '<b>' })] };
  const save = (one) => SessionFile.pack({ ...session(), cache: one }).then(SessionFile.read);
  assert.deepEqual((await save({ ...cache, on: true, problem: 'one' })).cache, cache);
  assert.equal((await SessionFile.read(await SessionFile.pack(session()))).cache, null);
  for (const caches of [[null], [{ size: 32768, line: 32 }]]) assert.deepEqual((await save({ ...cache, caches })).cache.caches, caches);
  for (const caches of [[], [{ size: '<b>', line: 32 }], [{ size: 32767, line: 32 }], [{ size: 32768, line: 0 }]]) await assert.rejects(save({ ...cache, caches }), /damaged/);
  for (const wrong of [{ target: 'constructor' }, { target: 'esp32p4' }, { units: [2] }, { units: [] }, { units: [0, 0] }, { samples: [sample(1, { values: [1] })] }, { samples: [sample(1, { values: Array(10).fill(2 ** 32) })] }, { samples: [sample('1')] }, { samples: [sample(2), sample(1)] }, { samples: 5 }]) {
    await assert.rejects(save({ ...cache, ...wrong }), /damaged/, JSON.stringify(wrong));
  }
});

test('the values of the live variables are saved with it', async () => {
  const sample = (at, more) => ({ at, took: 2.5, values: [at, 2 ** 32 - 1], ...more });
  const variables = { target: 'esp32p4', symbols: [{ name: 's_<b>', address: 0x4ff15ac4 }, { name: 'two', address: 0x4ff15ac8 }], cut: true, samples: [sample(1), sample(2, { gap: '<b>' })] };
  const save = (one) => SessionFile.pack({ ...session(), variables: one }).then(SessionFile.read);
  assert.deepEqual((await save({ ...variables, on: true, problem: 'one', run: 3 })).variables, variables);
  assert.equal((await SessionFile.read(await SessionFile.pack(session()))).variables, null);
  const [one, two] = variables.symbols;
  for (const wrong of [{ target: 'esp32c5' }, { target: 'constructor' }, { cut: 1 }, { symbols: [one] }, { symbols: [] }, { symbols: [one, one] }, { symbols: [one, { ...two, address: 0x4ff15ac9 }] }, { symbols: [one, { ...two, address: 0x4ffc0000 }] }, { symbols: [one, { ...two, name: 5 }] },
    { samples: [] }, { samples: 5 }, { samples: [sample(1, { values: [1] })] }, { samples: [sample(1, { values: [1, 2 ** 32] })] }, { samples: [sample(1, { values: [1, -1] })] }, { samples: [sample(1, { took: -1 })] }, { samples: [sample('1')] }, { samples: [sample(2), sample(1)] }, { samples: Array.from({ length: 3001 }, (_, at) => sample(at)) }]) {
    await assert.rejects(save({ ...variables, ...wrong }), /damaged/, JSON.stringify(wrong).slice(0, 100));
  }
});

test('the heap, its damage and who wrote are saved with it', async () => {
  const by = { calls: ['<b>() at main.c:7'], task: 'main', core: 0, interrupt: false, source: { file: 'main.c', line: 7, from: 6, lines: ['<b>', 'two'] } };
  const block = { address: 0x1010, size: 16, free: false, guard: { asked: 4, good: false }, owner: { kind: 'stack', root: 'task', name: '<b>' }, top: 0x1014, decoded: { type: 'one', path: 'next', rows: [{ name: '<b>', type: 'int', at: 0, size: 4, depth: 1, value: '7' }] } };
  const region = { name: 'RAM', start: 0x1000, size: 64, free: 8, low: 4, problem: null, blocks: [block, { address: 0x1024, size: 12, free: true }] };
  const row = { pc: 0x42000000, writes: 2, was: 1, now: 255, at: 3, by: { name: '<b>', file: 'main.c', line: 7, text: 'x++;', rom: false, start: 0x42000000 } };
  const all = {
    heap: { address: 0x1000, typed: true, heaps: [region], ram: new Uint8Array(64).fill(255) },
    changes: { name: 's_<b>', size: 1, rows: [row], by: { ...by, was: 1, now: 255 } },
    crash: { from: 'heap', damage: { kind: 'guard', at: 0x1018, text: '<b>', block: { address: 0x1010, size: 4, free: false, owner: null, name: null } }, by: { ...by, earlier: [by] } },
  };
  const save = (more) => SessionFile.pack({ ...session(), ...all, ...more }).then(SessionFile.read);
  const back = await save();
  assert.deepEqual([{ ...back.heap, ram: [...back.heap.ram] }, back.changes, back.crash, back.others], [{ ...all.heap, ram: [...all.heap.ram] }, all.changes, all.crash, []]);
  const none = await save({ heap: null, changes: null, crash: null });
  assert.deepEqual([none.heap, none.changes, none.crash], [null, null, null]);
  const heap = (more) => ({ heap: { ...all.heap, heaps: [{ ...region, ...more }] } });
  const only = (more) => heap({ blocks: [{ ...block, ...more }] });
  const crash = (more) => ({ crash: { ...all.crash, ...more } });
  for (const wrong of [heap({ start: '<b>' }), heap({ size: 20 }), heap({ low: undefined }), only({ size: 0 }), only({ size: 400 }), only({ address: 4 }), only({ top: null }), only({ owner: { ...block.owner, root: '"><b>' } }), only({ decoded: { type: 'one', rows: [{}] } }),
    heap({ blocks: [block, block] }), { heap: { ...all.heap, ram: new Uint8Array(8) } }, { changes: { ...all.changes, size: 3 } }, { changes: { ...all.changes, rows: [] } }, { changes: { ...all.changes, rows: [{ ...row, now: 256 }] } }, { changes: { ...all.changes, rows: [{ ...row, by: { line: '<b>' } }] } },
    { changes: { ...all.changes, by } }, crash({ damage: null }), crash({ damage: { ...all.crash.damage, kind: 'constructor' } }), crash({ by: { ...by, core: '<b>' } }), crash({ by: { ...by, source: { from: '<b>', line: 1, lines: [] } } })]) {
    await assert.rejects(save(wrong), /damaged/, JSON.stringify(wrong).slice(0, 200));
  }
});

test('a hardware trace and a profile are saved with it', async () => {
  const trace = { about: 'one', calls: '<b>', code: 'two', raw: new Uint8Array([0, 255, 128, 10]) };
  const flame = { name: 'made', shared: { frames: [{ name: 'main' }, { name: '<b>' }] }, profiles: [{ samples: [[0], [0, 1]], weights: [1, 2] }] };
  const profile = { about: 'three', hot: { total: 3, lines: [{ function: 'main', file: null, line: null, count: 3 }] }, flame };
  const pack = (change = () => {}) => {
    const all = structuredClone({ trace, profile });
    change(all);
    return SessionFile.pack({ ...session(), ...all }).then(SessionFile.read);
  };
  const back = await pack();
  assert.deepEqual([{ ...back.trace, raw: [...back.trace.raw] }, back.profile, back.others], [{ ...trace, raw: [0, 255, 128, 10] }, profile, []]);
  assert.deepEqual([(await pack((all) => { all.trace = null; })).trace, (await pack((all) => { all.profile = null; })).profile], [null, null]);
  assert.equal((await pack((all) => { all.profile = { about: 'x', problem: 'no lines', flame }; })).profile.problem, 'no lines');
  // The counts of the whole trace come too, if the trace had them.
  const stats = { tables: [{ cores: [0], instructions: 5, distinct_pcs: 1, branches: { taken: 3, not_taken: 2 }, kinds: { branch: 5 }, mnemonics: [{ mnemonic: '<b>', count: 5 }],
    pcs: [{ pc: '0x42000006', function: '<b>', file: null, line: null, mnemonic: 'beq', size: 4, kind: 'branch', count: 5, taken: 3, not_taken: 2 }] }] };
  assert.deepEqual((await pack((all) => { all.trace.stats = stats; })).trace.stats, stats);
  const counted = { tables: [{ ...stats.tables[0], functions: [{ function: '<b>', count: 5 }] }] };
  assert.deepEqual((await pack((all) => { all.trace.stats = counted; })).trace.stats, counted);
  for (const wrong of [
    (all) => { all.trace.calls = 5; },
    (all) => { all.trace.stats = { tables: [{ ...stats.tables[0], pcs: [{ ...stats.tables[0].pcs[0], taken: 4 }] }] }; },
    (all) => { all.trace.stats = { tables: [{ ...stats.tables[0], pcs: [{ ...stats.tables[0].pcs[0], pc: '<b>' }] }] }; },
    (all) => { all.trace.stats = { tables: [{ ...stats.tables[0], kinds: { constructor: 1 } }] }; },
    (all) => { all.trace.stats = { tables: [{ ...stats.tables[0], functions: [{ function: 5, count: 5 }] }] }; },
    (all) => { all.trace.stats = { tables: [{ ...stats.tables[0], instructions: 0 }] }; },
    (all) => { all.profile.hot.total = 0; },
    (all) => { all.profile.hot.lines[0].count = 4; },
    (all) => { all.profile.hot.lines[0].function = {}; },
    (all) => { all.profile.flame.shared.frames[1].name = 5; },
    (all) => { all.profile.flame.profiles[0].samples[1] = [0, 2]; },
    (all) => { all.profile.flame.profiles[0].weights.pop(); },
    (all) => { all.profile.flame.profiles[0].weights[0] = -1; },
    (all) => { all.profile.flame.profiles[0].samples[0] = Array(1001).fill(0); },
    (all) => { all.profile.flame.profiles = []; },
  ]) await assert.rejects(pack(wrong), /damaged/, String(wrong));
  await assert.rejects(changed('manifest.json', (one) => { one.files.push(one.files[0]); }), /damaged/, 'the same path twice');
});

test('what the page worked out is not saved, and is the same again', async () => {
  const one = session();
  one.recordings.forEach(EspTime.prepare);
  const [back] = (await SessionFile.read(await SessionFile.pack(one))).recordings;
  assert.equal(back.stretches, undefined);
  assert.deepEqual(plain(EspTime.prepare(back).sum), plain(one.recordings[0].sum));
});

test('other programs can open the file and find a structure in it', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'esp-debug-lab-zip-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'one.zip');
  fs.writeFileSync(file, Buffer.from(await (await SessionFile.pack(session())).arrayBuffer()));
  try {
    execFileSync('unzip', ['-q', file, '-d', folder]);
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('there is no unzip here');
    throw error;
  }
  assert.deepEqual(fs.readdirSync(folder, { recursive: true }).sort(), ['commands.json', 'manifest.json', 'one.zip', 'openocd.log', 'traffic', 'traffic/001-halt.json', 'traffic/002-mdw-0x0.json', 'uart.jsonl']);
  assert.equal(fs.readFileSync(path.join(folder, 'openocd.log'), 'utf8'), 'Info : <one>\n\nError: two\n');
  // A file that another program packed again opens too.
  fs.rmSync(file);
  execFileSync('zip', ['-qr', file, '.'], { cwd: folder });
  assert.equal((await SessionFile.read(new Blob([fs.readFileSync(file)]))).recordings.length, 2);
  return undefined;
});

test('a kind of file that is not known yet is named and does no harm', async () => {
  const back = await changed('manifest.json', (one) => { one.files.push({ kind: 'trace', path: 'trace/app.svdat' }); });
  assert.deepEqual([back.others, back.recordings.length], [['trace/app.svdat'], 2]);
});

test('markup in decoded values is refused', async () => {
  const bad = '<img src=x onerror=alert(1)>';
  await assert.rejects(changed('traffic/001', (one) => { one.items[0].got = bad; }), /damaged/);
  await assert.rejects(changed('traffic/001', (one) => { one.speed = [bad]; }), /damaged/);
  await assert.rejects(changed('traffic/001', (one) => { one.groups[0].answer = { [bad]: 1 }; }), /damaged/);
});

test('a session that does not fit together is refused', async () => {
  await assert.rejects(changed('traffic/001', (one) => { one.groups[0].items = [100000]; }), /damaged/);
  await assert.rejects(changed('traffic/001', (one) => { one.items[0].to = 1e9; }), /damaged/);
  await assert.rejects(changed('traffic/001', (one) => { one.time = '5'; }), /damaged/);
  await assert.rejects(changed('commands.json', (one) => { one[1].traffic = 'traffic/none.json'; }), /damaged/);
  await assert.rejects(changed('manifest.json', (one) => { one.version = 2; }), /another version/);
  await assert.rejects(changed('manifest.json', (one) => { one.name = 'other'; }), /no session/);
});

test('a recording that would stop the page is refused', async () => {
  await assert.rejects(changed('traffic/001', (one) => { delete one.entries.find(({ begin }) => begin).begin.due; }), /damaged/);
  await assert.rejects(changed('traffic/001', (one) => { one.entries[0].begin.repeats = 1e9; }), /damaged/);
  await assert.rejects(changed('traffic/001', (one) => { delete one.entries[0].bytes; }), /damaged/);
  await assert.rejects(changed('traffic/001', (one) => { one.groups[0].items = []; }), /damaged/);
  await assert.rejects(changed('traffic/001', (one) => { one.groups[0].cause = 'none'; }), /damaged/);
  await assert.rejects(changed('traffic/001', (one) => { one.polls = { looks: '2', trips: 3 }; }), /damaged/);
});

test('repeats without an end do not stop the signals', () => {
  const begin = { clock: 0, state: 1, last: 0, repeats: 0, ones: 0, asked: 0, due: 0 };
  assert.ok(EspSignals.clockOf([{ way: 'out', bytes: 'ff'.repeat(100), begin }], 0, 99) === null);
});

test('the last line counts also without an end of line', async () => {
  const read = await Zip.read(await SessionFile.pack(session()), 1e9);
  const text = async (name) => new TextDecoder().decode(await read(name));
  const names = JSON.parse(await text('manifest.json')).files.map((one) => one.path);
  const files = await Promise.all(['manifest.json', ...names].map(async (name) => ({ path: name, content: (await text(name)).replace(/\n$/, '') })));
  const back = await SessionFile.read(await Zip.write(files));
  assert.deepEqual([back.log, back.uart], [session().log, session().uart]);
});

test('a damaged zip file is refused, and so is one that is too large', async () => {
  const bytes = new Uint8Array(await (await SessionFile.pack(session())).arrayBuffer());
  await assert.rejects(SessionFile.read(new Blob([bytes.slice(0, bytes.length / 2)])), /damaged/);
  const broken = bytes.slice();
  broken[60] ^= 255;
  await assert.rejects(SessionFile.read(new Blob([broken])), /damaged/);
  const open = await Zip.read(await Zip.write([{ path: 'zeros', content: new Uint8Array(1e6) }]), 1e5);
  await assert.rejects(open('zeros'), /too large/);
  assert.deepEqual([await Zip.is(new Blob([bytes])), await Zip.is(new Blob(['PK'])), await Zip.is(new Blob([]))], [true, false, false]);
});

test('the hotspots are saved with it', async () => {
  const range = { middle: 2, least: 1, most: 3 };
  const spots = { about: 'From 60 samples.', list: [{ name: '<b>one</b>', address: 0x42000000, share: 0.1, score: 0.9, why: null, calls: 10, fills: range, reads: range, code: range }, { name: 'two', address: 0x42000010, why: 'quiet', calls: 0 }] };
  const save = (one) => SessionFile.pack({ ...session(), spots: one }).then(SessionFile.read);
  assert.deepEqual((await save({ ...spots, more: 1 })).spots, spots);
  assert.equal((await SessionFile.read(await SessionFile.pack(session()))).spots, null);
  for (const wrong of [{ name: 5 }, { why: 'toString' }, { fills: { ...range, most: 0 } }, { reads: undefined }, { score: 7 }, { address: -1 }]) {
    await assert.rejects(save({ ...spots, list: [{ ...spots.list[0], ...wrong }] }), /damaged/, JSON.stringify(wrong));
  }
});

test('the sample of the README opens', async () => {
  const session = await SessionFile.read(new Blob([fs.readFileSync(path.join(__dirname, '..', 'web', 'samples', 'esp32c5-session.zip'))]));
  const steps = session.recordings.flatMap(({ groups }) => groups.map(({ text }) => text));
  assert.ok(steps.includes('request hart resume') && !steps.some((text) => /^ask /.test(text)), 'an old name of a step stayed');
  assert.equal(session.recordings.length, 11);
  for (const part of ['crash', 'trace', 'profile', 'cache', 'spots', 'variables', 'changes', 'heap']) assert.ok(session[part], `it has no ${part}`);
});
