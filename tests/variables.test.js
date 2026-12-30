// The live variables without a chip. A stand-in says what was read, and nothing may be written.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Changes = require('../web/changes.js');
const VariableView = require('../web/variable-view.js');
const { VariableMonitor, choose, valueOf, variableOf, withNames } = require('../server/variables.js');
const FakeVariables = require('./esp/variables.js');

const wait = (time) => new Promise((resolve) => { setTimeout(resolve, time); });

// What the monitor needs of a session. Without `runs` a test takes the samples itself.
async function watch({ target = 'esp32c5', words = '0x40801000=1,2,3,4,5,6,7,8 0x40802000=9.', at = [0x40801000, 0x40802000], runs = false } = {}) {
  const chip = new FakeVariables(words);
  chip.core = target;
  let turn = Promise.resolve();
  const esp = {
    target, elf: 'app.elf', hash: { text: 'abc' }, problem: null, same: true, compared: 0, sent: [], collected: 0,
    ask: (work) => { const result = turn.then(work); turn = result.catch(() => {}); return result; },
    within: (one) => one, collect() { this.collected += 1; },
    async send(text) { this.sent.push(text); await this.before?.(); return chip.answer(text); },
    compare({ hash, code }) { assert.deepEqual([hash, code], [this.hash, undefined]); this.compared += 1; return this.ask(async () => { await this.held; return this.same; }); },
  };
  const monitor = new VariableMonitor(esp, at.map((address, index) => ({ name: `v${index}`, address })));
  if (!runs) monitor.plan = () => {};
  const look = async () => { monitor.asked = -Infinity; await monitor.look(); };
  return { chip, esp, monitor, look };
}

test('only variables of 4 bytes in the RAM of the chip can be chosen', () => {
  const one = (name, address, more) => ({ name, address, size: 4, object: true, section: '.dram0.bss', ...more });
  const symbols = [one('good', 0x40801000), one('data', 0x40801004, { section: '.dram0.data' }), one('same', 0x40801000), one('run', 0x40801010, { object: false }),
    one('byte', 0x40801014, { size: 1 }), one('odd', 0x40801016), one('low', 0x40000000), one('rtc', 0x40801018, { section: '.rtc.bss' }), one('last', 0x4085fffc), one('past', 0x40860000), one('p4', 0x4ff15ac4)];
  const names = (...list) => () => choose(list, symbols, 'esp32c5');
  assert.deepEqual(names('good', 'data', 'last')(), [{ name: 'good', address: 0x40801000 }, { name: 'data', address: 0x40801004 }, { name: 'last', address: 0x4085fffc }]);
  assert.deepEqual(choose(['p4'], symbols, 'esp32p4'), [{ name: 'p4', address: 0x4ff15ac4 }]);
  for (const [list, why] of [[[], /one to 4/], [['good', 'data', 'last', 'twice', 'odd'], /one to 4/], [[5], /one to 4/], [['goo'], /has no variable goo/], [['0x40801000'], /has no variable/], [['good', 'good'], /same variable/],
    [['good', 'same'], /same variable/], [['run'], /no variable/], [['byte'], /1 byte\./], [['odd'], /internal RAM/], [['low'], /internal RAM/], [['rtc'], /internal RAM/], [['past'], /internal RAM/], [['p4'], /internal RAM/]]) assert.throws(names(...list), why, String(list));
  assert.throws(() => choose('good', symbols, 'esp32c5'), /one to 4/);
  for (const target of ['esp32', 'constructor']) assert.throws(() => choose(['good'], symbols, target), /internal RAM/);
  for (const [target, address] of [['esp32c2', 0x3fcb0000], ['esp32c3', 0x3fc90000], ['esp32c6', 0x40801000], ['esp32c61', 0x40801000], ['esp32h2', 0x40801000], ['esp32h21', 0x40801000], ['esp32h4', 0x40811000], ['esp32s31', 0x2f001000]]) {
    assert.deepEqual(choose(['one'], [one('one', address)], target), [{ name: 'one', address }], target);
  }
});

test('values are read while the app runs, and nothing is written', async () => {
  for (const target of ['esp32c5', 'esp32p4']) {
    const at = target === 'esp32c5' ? [0x40801000, 0x40802044] : [0x4ff01000, 0x4ff02044];
    const { chip, esp, monitor, look } = await watch({ target, at, words: `${at[0]}=0,1,4294967295` });
    await monitor.start();
    await look();
    await look();
    const { samples, symbols, on, paused, problem, cut } = monitor.report();
    assert.deepEqual([samples.map(({ values }) => values), on, paused, problem, cut], [[[0, 7], [1, 7], [4294967295, 7]], true, null, null, false]);
    assert.ok(samples.every((one, index) => one.took >= 0 && !one.gap && (index === 0 || one.at > samples[index - 1].at)));
    assert.deepEqual(symbols.map(({ address }) => address), at);
    assert.deepEqual([esp.compared, chip.reads, esp.collected], [1, 3, 4]);
    // Only the P4 has a cache there, and its registers are only looked at.
    assert.equal(esp.sent.at(-1).includes('read_memory 0x3ff1009c 32 2'), target === 'esp32p4');
  }
});

test('a start that cannot work says why and leaves nothing', async () => {
  for (const [change, why] of [
    [({ chip }) => { chip.state = 'halted'; }, /Press Resume before starting Live variables/],
    [({ chip }) => { chip.core = 'esp32c5.lp.cpu0'; }, /Select the core esp32c5/],
    [({ esp }) => { esp.same = false; }, /not from the app on the chip/],
    [({ esp }) => { esp.same = null; }, /Nobody can say yet/],
    [({ esp }) => { esp.same = 'code'; }, /Nobody can say yet/],
    [({ chip }) => { chip.reply = '1 Failed to read memory'; }, /could not read the variables.*Failed to read/],
    [({ chip }) => { chip.reply = '0 values 0x1'; }, /gave no values/],
    [({ chip }) => { chip.reply = '0 values 0x1 0x100000000'; }, /gave no values/],
    [({ chip }) => { chip.reply = '0 values 0x1 -1'; }, /gave no values/],
    [({ chip }) => { chip.reply = '0 values ? 0x1'; }, /could be an old one/],
  ]) {
    const all = await watch();
    change(all);
    await assert.rejects(all.monitor.start(), why);
    assert.deepEqual([all.monitor.on, all.monitor.report()], [false, null]);
  }
});

test('every command makes a gap and asks for the app again before the next value', async () => {
  const { chip, esp, monitor, look } = await watch();
  await monitor.start();
  await look();
  monitor.interrupt('a command was sent');
  monitor.interrupt('the chip has changed its state');
  chip.state = 'halted';
  await look();
  assert.deepEqual([monitor.report().paused, chip.reads, esp.compared], ['the target is halted', 2, 1]);
  chip.state = 'running';
  // While nobody knows the app, its variables are not read.
  for (esp.same of [null, 'code']) await look();
  assert.deepEqual([chip.reads, esp.compared, monitor.report().samples.length], [2, 3, 2]);
  esp.same = true;
  await look();
  await look();
  assert.deepEqual([monitor.report().samples.map(({ gap }) => gap), esp.compared, monitor.report().paused, monitor.run], [[undefined, undefined, 'a command was sent', undefined], 4, null, 1]);
  // It is asked at most twice a second.
  monitor.interrupt('a command was sent');
  esp.same = null;
  await look();
  await monitor.look();
  assert.equal(esp.compared, 5);
  esp.same = false;
  await assert.rejects(look(), /Another app runs/);
});

test('an answer that comes after a command is not used', async () => {
  const { chip, esp, monitor, look } = await watch();
  await monitor.start();
  monitor.interrupt('one');
  let go;
  esp.held = new Promise((resolve) => { go = resolve; });
  const pending = look();
  await wait(5);
  monitor.interrupt('two');
  go();
  await pending;
  assert.deepEqual([chip.reads, monitor.samples.length], [1, 1], 'the old answer about the app was believed');
  await look();
  assert.deepEqual(monitor.samples.map(({ gap }) => gap), [undefined, 'one']);
  // The same for values that were on their way.
  esp.before = async () => { esp.before = null; monitor.interrupt('three'); };
  await look();
  assert.deepEqual([monitor.samples.length, monitor.gap], [2, 'three']);
  esp.before = async () => { esp.before = null; monitor.stop(); };
  await look();
  assert.deepEqual([monitor.samples.length, monitor.report().on], [2, false]);
});

test('a value that can be an old one is a gap', async () => {
  const { chip, monitor, look } = await watch({ target: 'esp32p4', at: [0x4ff01000], words: '0x4ff01000=1,2,3,4,5,6,7,8,9' });
  await monitor.start();
  chip.stale = 1;
  await look();
  assert.deepEqual([monitor.samples.length, monitor.paused], [1, null], 'one of them needs no words');
  await look();
  assert.deepEqual(monitor.samples.map(({ values: [value], gap }) => [value, gap?.slice(0, 22)]), [[1, undefined], [3, 'the app uses its cache']]);
  chip.stale = 5;
  for (let index = 0; index < 5; ++index) await look();
  assert.match(monitor.report().paused, /could be an old one/);
  await look();
  assert.deepEqual([monitor.report().paused, monitor.samples.length], [null, 3]);
});

test('the timer goes on by itself, one batch at a time, until it is stopped', async () => {
  const { chip, esp, monitor } = await watch({ runs: true });
  let now = 0;
  let most = 0;
  esp.before = async () => { most = Math.max(most, ++now); await wait(20); now -= 1; };
  await monitor.start();
  await wait(650);
  const { samples } = monitor.report();
  assert.ok(samples.length >= 4 && samples.length <= 8, `${samples.length} samples`);
  assert.equal(most, 1);
  monitor.stop();
  monitor.stop();
  const { reads } = chip;
  await wait(250);
  assert.ok(chip.reads <= reads + 1);
  // One that fails ends by itself and keeps what it has.
  const other = await watch({ runs: true });
  await other.monitor.start();
  other.chip.reply = '1 Failed to read memory';
  await wait(250);
  const { on, problem, samples: left } = other.monitor.report();
  assert.deepEqual([on, left.length], [false, 1]);
  assert.match(problem, /could not read the variables/);
});

test('samples stay until the page has them, and not more than five minutes', async () => {
  const { monitor, look } = await watch({ words: '0x40801000=0,1' });
  await monitor.start();
  await look();
  assert.equal(monitor.report().samples.length, 2);
  assert.equal(monitor.report({ run: 5, seen: 2 }).samples.length, 2, 'that is another run');
  assert.equal(monitor.report({ run: 1, seen: 'all' }).samples.length, 2);
  assert.deepEqual([monitor.report({ run: 1, seen: 2 }).samples.length, monitor.report({ run: 1, seen: 1 }).first], [0, 2]);
  // The gap is told also if the page has taken all samples before it.
  monitor.interrupt('one');
  await look();
  assert.equal(monitor.report().samples[0].gap, 'one');
  for (let index = 0; index < 3000; ++index) await monitor.sample();
  const { first, samples, cut } = monitor.report();
  assert.deepEqual([first, samples.length, cut, samples[0].gap], [302, 2701, true, 'the page did not ask for a while']);
});

test('what the reader sees follows the kind, and nothing is drawn over a gap', () => {
  const samples = [0, 1, 4294967295].map((value, index) => ({ at: index * 100, took: 1, values: [value, 5] }));
  assert.deepEqual([VariableView.range(samples, 0, 'unsigned'), VariableView.range(samples, 0, 'signed'), VariableView.range(samples, 1, 'signed')], [[0, 4294967295], [-1, 1], [5, 5]]);
  const span = { from: 0, to: 200 };
  assert.equal(VariableView.path(samples, 0, 'signed', span, [-1, 1]), 'M0.0 50.0H500.0V5.0H1000.0V95.0');
  assert.equal(VariableView.path(samples, 1, 'signed', span, [5, 5]), 'M0.0 50.0H500.0V50.0H1000.0V50.0', 'a constant is a line in the middle');
  samples[1].gap = 'one';
  assert.equal(VariableView.path(samples, 0, 'signed', span, [-1, 1]), 'M0.0 50.0h2M500.0 5.0H1000.0V95.0');
  assert.deepEqual([VariableView.when(samples, 0), VariableView.when(samples, 50), VariableView.when(samples, 150), VariableView.when(samples, -1)], [samples[0], null, samples[1], null]);
});

test('a watchpoint stands on a variable of 1, 2 or 4 bytes, and a value has to fit into it', () => {
  const of = (name, size, address = 0x40801000, more = {}) => ({ name, size, address, object: true, section: '.dram0.bss', ...more });
  const symbols = [of('s_flag', 1, 0x40801003), of('s_count', 4), of('s_odd', 4, 0x40801006), of('s_list', 12), of('s$two', 4), of('s$two', 4, 0x40801010), of('app_main', 4, 0x42000000, { object: false }), of('s_table', 4, 0x42001000)];
  assert.deepEqual(variableOf(symbols, 's_flag', 'esp32c5'), { address: 0x40801003, size: 1 });
  assert.deepEqual(variableOf(symbols, 's_count', 'esp32c5'), { address: 0x40801000, size: 4 });
  for (const [name, why] of [['s_odd', /internal RAM/], ['s_table', /internal RAM/], ['s_list', /12 bytes/], ['s$two', /2 symbols/], ['app_main', /no variable/], ['x', /no variable x/], [undefined, /no variable/]]) assert.throws(() => variableOf(symbols, name, 'esp32c5'), why);
  assert.deepEqual([['0', 4], ['-1', 1], ['0xff', 1], [' 500 ', 2], ['-1', 4]].map(([text, size]) => valueOf(text, size)), [0, 255, 255, 500, 0xffffffff]);
  for (const [text, size] of [['256', 1], ['-129', 1], ['1; halt', 4], ['', 4], ['4294967296', 4]]) assert.equal(valueOf(text, size), NaN, text);
});

test('only a part of a known variable is looked up in the types', async () => {
  const symbols = [{ name: 's_wifi', address: 0x40801000, size: 36, object: true }, { name: 'state.0', address: 0x40801040, size: 4, object: true }, { name: 'main', address: 0x42000000, size: 9 }];
  assert.equal(await withNames('none.elf', symbols, ['s_wifi', 'state.0', 'other.x', 'main.x', 's_wifi.x);quit()', 's_wifi->x', 's_wifi.', '[1]', '']), symbols);
  assert.deepEqual(variableOf(await withNames('none.elf', symbols, ['state']), 'state', 'esp32c5'), { address: 0x40801040, size: 4 }, 'the static variable of a function');
});

test('a static variable is found by its function or its file, and never guessed', async (t) => {
  const { mkdtemp, writeFile, rm } = require('node:fs/promises');
  const folder = await mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'names-'));
  t.after(() => rm(folder, { recursive: true }));
  const compiler = require('node:util').promisify(require('node:child_process').execFile);
  const file = (name) => require('node:path').join(folder, name);
  await writeFile(file('one.c'), 'static int s_x; static struct { int a, b; } s_y; static struct { int a, null; } s_nullable; static int m; void tick(void) { static int n; static struct { int a, b; } sum; n++; sum.b += n; s_x++; s_y.b++; s_nullable.null++; } void tock(void) { static int n; n--; { static int m; m++; } } void most(void) { m++; }');
  await writeFile(file('two.c'), 'static int s_x; int s_y; void tick(void); void tock(void); void most(void); void _start(void) { s_x++; s_y++; tick(); tock(); most(); }');
  try {
    await compiler('riscv32-esp-elf-gcc', ['-g', '-O1', '-nostdlib', '-Wl,--section-start=.dram0.bss=0x40801000', '-o', file('a.elf'), file('one.c'), file('two.c')], require('../server/crash.js').tools());
  } catch (error) {
    if (error.code !== 'ENOENT' && error.status !== 400) throw error;
    return t.skip('The tools of ESP-IDF are not here.');
  }
  const symbols = await require('../server/program.js').readSymbols(file('a.elf'));
  const look = async (name) => (await withNames(file('a.elf'), symbols, [name])).find((one) => one.name === name)?.address;
  const [first, second] = await Promise.all(['tick::n', 'one.c::tock::n'].map(look));
  assert.deepEqual([first, second].sort(), symbols.filter((one) => /^n\./.test(one.name)).map((one) => one.address).sort());
  assert.notEqual(first, second);
  assert.equal(await look('tock::m'), symbols.find((one) => /^m\./.test(one.name)).address);
  assert.equal(await look('one.c::m'), symbols.find((one) => one.name === 'm').address, 'not the one in a function');
  assert.equal(await look('s_nullable.null'), symbols.find((one) => one.name === 's_nullable').address + 4);
  assert.equal(await look('sum.b'), symbols.find((one) => /^sum\./.test(one.name)).address + 4);
  assert.equal(await look('one.c::s_y.b'), symbols.find((one) => one.name === 's_y' && one.file).address + 4);
  assert.equal(await look('::s_y'), symbols.find((one) => one.name === 's_y' && !one.file).address);
  for (const [name, why] of [['n', /2 variables n\. .*: (tick::n, tock::n|tock::n, tick::n)\.$/], ['s_x', /one\.c::s_x, two\.c::s_x|two\.c::s_x, one\.c::s_x/], ['s_y', /(^|[ ,])::s_y/], ['m', /one\.c::m, tock::m|tock::m, one\.c::m/], ['tick::tick::n', /not in the ELF file/], ['tick::one.c::n', /not in the ELF file/], ['tuck::n', /not in the ELF file, but n is.*tick::n/]]) await assert.rejects(look(name), why, name);
  assert.equal(await look('tick::other'), undefined);
});

test('the writes of one line are added up, and its last one counts', () => {
  const add = { name: 'add', rom: false, file: 'a.c', line: 7, text: 'n += <b>;' };
  const rows = [{ pc: 2, writes: 3, was: 1, now: 2, at: 9, by: add }, { pc: 4, writes: 2, was: 5, now: 6, at: 4, by: add }, { pc: 8, writes: 9, was: 7, now: 0, at: 1, by: { name: 'memset', rom: true, file: null, line: null, text: null } }];
  assert.deepEqual(Changes.lines(rows).map(({ writes, was, now }) => [writes, was, now]), [[9, 7, 0], [5, 1, 2]]);
  assert.match(Changes.draw({ name: 'n', size: 4, rows }), /memset\(\) in the ROM.*9 writes.*last 7 → 0.*add\(\) at a\.c:7.*n \+= &(#60|lt);b/s);
  const from = (line, pc = 8) => ({ ...rows[2], pc, by: { ...rows[2].by, name: 'strcpy', caller: { ...add, name: 'set', line } } });
  assert.deepEqual(Changes.lines([from(1), from(2), from(1, 10)]).map(({ writes }) => writes), [18, 9], 'each caller counts for itself');
  assert.match(Changes.draw({ name: 'n', size: 4, rows: [from(1)] }), /strcpy\(\) in the ROM<.*Called by set\(\) at a\.c:1<.*n \+= /s);
});
