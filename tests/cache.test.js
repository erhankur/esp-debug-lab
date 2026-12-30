// The cache monitor without a chip. A stand-in for the counters says what was read and written.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const CacheCounters = require('../web/cache-counters.js');
const { CacheMonitor } = require('../server/cache.js');
const FakeCache = require('./esp/cache.js');

// What the monitor needs of a session. Its timer is taken away, so that a test takes the samples.
function watch(target) {
  const chip = new FakeCache(target);
  const esp = { target, problem: null, ask: (work) => Promise.resolve().then(work), within: (one) => one, send: async (text) => chip.answer(text), collect() {} };
  const monitor = new CacheMonitor(esp);
  monitor.plan = () => {};
  return { chip, esp, monitor };
}
const c5 = (at, accesses, fills, stalls = 0, more = {}) => ({ at, took: 1, values: [accesses, stalls, 0, fills, 0, 0, 0, 0, 0, 0], ...more });
const between = (one, next) => CacheCounters.between('esp32c5', [0], one, next);

test('the misses are line fills divided by accesses, and stalls change nothing', () => {
  for (const stalls of [0, 1e6]) {
    const { time, rows: [row] } = between(c5(0, 1000, 20, 5), c5(100, 1500, 25, 5 + stalls));
    assert.deepEqual([time, row.accesses, row.fills, row.stalls, CacheCounters.misses(row).toFixed(2)], [100, 500, 5, stalls, '1.00']);
  }
  assert.equal(CacheCounters.misses(between(c5(0, 1000, 20), c5(100, 1000, 20)).rows[0]), null, 'no access is not zero misses');
});

test('what nobody can know is no number', () => {
  assert.equal(between(c5(0, 1000, 20), c5(100, 900, 25)), null, 'the counters were cleared');
  assert.equal(between(c5(0, 1000, 20), c5(100, 1500, 25, 0, { gap: 'the target is halted' })), null);
  assert.equal(between(c5(100, 1000, 20), c5(100, 1500, 25)), null);
  // A full counter stands still, which is not the same as no accesses.
  const full = 2 ** 32 - 1;
  for (const before of [full - 10, full]) {
    const { rows: [row] } = between(c5(0, before, 20), c5(100, full, 25));
    assert.deepEqual([row.accesses, row.fills, CacheCounters.misses(row)], [null, 5, null]);
  }
  // Full stalls leave the misses alone.
  assert.equal(CacheCounters.misses(between(c5(0, 1000, 20, full), c5(100, 1500, 25, full)).rows[0]), 1);
  const { all, time, gaps } = CacheCounters.sum({ target: 'esp32c5', units: [0], samples: [c5(0, 1000, 20), c5(100, 1500, 25), c5(300, 9000, 900, 0, { gap: 'a command was sent' }), c5(400, 9500, 910), c5(500, full, 999)] });
  assert.deepEqual([all, time, gaps], [[{ accesses: 1000, fills: 15 }], 300, 1]);
});

test('old samples are thinned out without a change of the sums', () => {
  const samples = Array.from({ length: 101 }, (_, index) => c5(index * 100, index * index, index, 0, index % 7 === 3 ? { gap: 'one' } : {}));
  const sum = (some) => CacheCounters.sum({ target: 'esp32c5', units: [0], samples: some });
  const fewer = CacheCounters.thin(samples);
  assert.ok(fewer.length < 75);
  assert.deepEqual(sum(fewer), sum(samples));
  // Right after a gap there is no last interval.
  // What was counted before a counter got full stays, wherever that is.
  for (const end of [50, 51]) {
    const until = Array.from({ length: 101 }, (_, index) => c5(index * 100, index < end ? index * 10 : 2 ** 32 - 1, index));
    assert.deepEqual(sum(CacheCounters.thin(until)).all, sum(until).all);
  }
  assert.equal(sum([...samples, c5(20000, 20000, 200, 0, { gap: 'one' })]).last, null);
});

test('the numbers of now are those of the last second, and not from before a gap', () => {
  const samples = Array.from({ length: 50 }, (_, index) => c5(index * 100, index * 500, index * 5, 0));
  const recent = (list) => CacheCounters.recent({ target: 'esp32c5', units: [0], samples: list }, 1000);
  assert.deepEqual([recent(samples).time, recent(samples).rows[0].accesses, recent(samples).rows[0].fills], [1000, 5000, 50]);
  samples[45] = { ...samples[45], gap: 'one' };
  assert.equal(recent(samples).time, 400);
  assert.deepEqual([recent(samples.slice(0, 46)), recent(samples.slice(0, 1)), recent([])], [null, null, null]);
});

test('the registers are those of ESP-IDF', () => {
  // From cache_reg.h, by the names in cache_periph.c. The first of a unit and its line fills.
  const expected = {
    esp32c5: [['0x600c8178'], ['0x600c81bc 0x600c81c8 0x10', '0x600c81d0 0x600c81dc 0x20']],
    esp32p4: [['0x3ff1017c', '0x3ff102fc'], ['0x3ff10180 0x3ff1018c 0x1', '0x3ff10190 0x3ff1019c 0x2', '0x3ff101c0 0x3ff101cc 0x10', '0x3ff101d4 0x3ff101e0 0x20', '0x3ff10300 0x3ff1030c 0x100', '0x3ff10310 0x3ff1031c 0x200', '0x3ff10340 0x3ff1034c 0x1000', '0x3ff10354 0x3ff10360 0x2000']],
  };
  const hex = (value) => `0x${value.toString(16)}`;
  for (const [target, [controls, units]] of Object.entries(expected)) {
    const map = CacheCounters.of(target);
    const places = map.reads.flatMap(([address, count]) => Array.from({ length: count }, (_, index) => address + 4 * index));
    assert.deepEqual(map.controls.map(({ address }) => hex(address)), controls);
    assert.deepEqual(map.units.map(({ first, mask }) => [places[first], places[first + 3], mask].map(hex).join(' ')), units);
  }
  for (const other of ['esp32c6', 'esp32s3', 'constructor', undefined]) assert.equal(CacheCounters.of(other), null);
});

test('the size of the caches is read, and the counters work without it', async () => {
  assert.deepEqual([[0x80, 4], [1 << 10, 8], [0, 4], [0x81, 4], [1 << 13, 4], [0x80, 1 << 6], [NaN, 4]].map(([size, line]) => CacheCounters.geometry(size, line)),
    [{ size: 32768, line: 32 }, { size: 262144, line: 64 }, null, null, null, null, null]);
  for (const [target, count] of [['esp32c5', 1], ['esp32p4', 3]]) {
    const { monitor } = watch(target);
    await monitor.start();
    assert.deepEqual(monitor.report().caches, Array(count).fill({ size: 32768, line: 32 }));
  }
  const { chip, monitor } = watch('esp32c5');
  chip.geometry = null;
  await monitor.start();
  assert.deepEqual([monitor.report().caches, monitor.own], [[null], true]);
});

test('only what was switched on is switched off again', async () => {
  for (const target of ['esp32c5', 'esp32p4']) {
    const { chip, monitor } = watch(target);
    // A bit that has nothing to do with it stays.
    chip.controls.fill(4);
    await monitor.start();
    assert.equal(chip.controls[0], 4 + (target === 'esp32c5' ? 0x30 : 0x33));
    await monitor.sample();
    await monitor.sample();
    const { samples, units, own } = monitor.report();
    assert.deepEqual([own, units.length], [true, target === 'esp32c5' ? 2 : 8]);
    const { rows } = CacheCounters.between(target, units, ...samples);
    assert.ok(rows.every((row) => row.accesses === 500 && row.fills === 5));
    assert.equal(monitor.report().samples.length, 2, 'an answer that got lost took the samples with it');
    assert.equal(monitor.report({ run: 7, seen: 2 }).samples.length, 2, 'another run was seen');
    assert.deepEqual([monitor.report({ run: 1, seen: 1 }).first, monitor.report({ run: 1, seen: 2 }).samples], [1, []]);
    assert.equal(await monitor.stop(), true);
    assert.ok(chip.controls.every((one) => one === 4));
  }
});

test('counters that the app uses are only read', async () => {
  const { chip, monitor } = watch('esp32c5');
  chip.controls[0] = 0x20;
  await monitor.start();
  await monitor.sample();
  assert.deepEqual([monitor.report().units, monitor.own], [[1], false]);
  chip.controls[0] = 0;
  await monitor.sample();
  assert.match(monitor.report().paused, /switched the counters off/);
  assert.equal(await monitor.stop(), true);
  assert.ok(chip.touched.every((one) => one === 'read'), 'something was written');
  // The app can also count what the L2 does for one core only.
  const one = watch('esp32p4');
  one.chip.controls[1] = 0x2000;
  await one.monitor.start();
  assert.deepEqual([one.monitor.report().units, one.monitor.own], [[7], false]);
});

test('a start that fails half way takes back what it did', async () => {
  const { chip, monitor } = watch('esp32p4');
  chip.refuse = 0x3ff102fc;
  await assert.rejects(monitor.start(), (error) => /could not reach/.test(error.message) && !/may still be on/.test(error.message));
  assert.deepEqual([chip.controls, monitor.on], [[0, 0], false]);
  const halted = watch('esp32c5');
  halted.chip.state = 'halted';
  await assert.rejects(halted.monitor.start(), /Press Resume first/);
  halted.chip.state = 'running';
  halted.chip.core = 'esp32c5.lp.cpu';
  await assert.rejects(halted.monitor.start(), /Select the core/);
  assert.deepEqual(halted.chip.touched, []);
});

test('halts, commands and resets begin a new interval', async () => {
  const { chip, monitor } = watch('esp32c5');
  await monitor.start();
  await monitor.sample();
  chip.state = 'halted';
  await monitor.sample();
  assert.match(monitor.report().paused, /halted/);
  chip.state = 'running';
  await monitor.sample();
  monitor.interrupt('a command was sent');
  await monitor.sample();
  await monitor.sample();
  chip.reset();
  await monitor.sample();
  assert.equal(chip.controls[0], 0x30, 'the reset ended it');
  await monitor.sample();
  const { samples, paused } = monitor.report();
  assert.deepEqual([paused, samples.map((one) => one.gap)], [null, [undefined, 'the target is halted', 'a command was sent', undefined, 'the chip was reset', undefined]]);
  assert.equal(await monitor.stop(), true);
});

test('counters that somebody else changes are left to them', async () => {
  const cleared = watch('esp32c5');
  await cleared.monitor.start();
  await cleared.monitor.sample();
  cleared.chip.values.fill(0);
  await cleared.monitor.sample();
  assert.equal(cleared.monitor.report().samples[1].gap, 'the counters were cleared');
  const { length } = cleared.chip.touched.filter((one) => one !== 'read');
  assert.equal(await cleared.monitor.stop(), true);
  assert.match(cleared.monitor.report().problem, /left them on/);
  assert.deepEqual([cleared.chip.controls[0], cleared.chip.touched.filter((one) => one !== 'read').length], [0x30, length]);

  const { chip, monitor } = watch('esp32c5');
  await monitor.start();
  await monitor.sample();
  chip.controls[0] = 0;
  await monitor.sample();
  assert.deepEqual([chip.controls[0], monitor.own], [0, false], 'they were switched on again');

  // It clears them after a command, and it takes them over right before Stop.
  const late = watch('esp32c5');
  await late.monitor.start();
  await late.monitor.sample();
  await late.monitor.sample();
  late.monitor.interrupt('a command was sent');
  late.chip.values.fill(0);
  await late.monitor.sample();
  assert.equal(late.monitor.own, false, 'the gap hides that somebody cleared them');
  const last = watch('esp32c5');
  await last.monitor.start();
  await last.monitor.sample();
  last.chip.before = () => { last.chip.controls[0] = 0x10; };
  await last.monitor.stop();
  assert.equal(last.chip.controls[0], 0x10, 'counters of the app were switched off');
  const early = watch('esp32c5');
  early.chip.before = () => { early.chip.controls[0] = 0x10; };
  await assert.rejects(early.monitor.start(), /just begun to use/);
  assert.equal(early.chip.controls[0], 0x10);

  // Without an answer nobody knows whether they are off.
  const lost = watch('esp32c5');
  await lost.monitor.start();
  lost.chip.broken = true;
  await assert.rejects(lost.monitor.sample(), /could not reach/);
  assert.equal(await lost.monitor.stop(), false);
  assert.match(lost.monitor.report().problem, /may still be on/);
});

test('only counters that were switched on here are cleared, before they are full', async () => {
  for (const target of ['esp32c5', 'esp32p4']) {
    const { chip, monitor } = watch(target);
    await monitor.start();
    await monitor.sample();
    const [before] = chip.controls;
    chip.values[1] = 3e9;
    await monitor.sample();
    await monitor.sample();
    const { samples, units, own } = monitor.report();
    assert.deepEqual([own, samples.length, chip.controls[0]], [true, 4, before]);
    assert.match(samples[2].gap, /nearly full/);
    assert.ok(samples[2].values.every((one) => one <= 9000));
    const { all, gaps } = CacheCounters.sum({ target, units, samples });
    assert.deepEqual([all[0], gaps], [{ accesses: 1000, fills: 10 }, 1]);
    assert.equal(await monitor.stop(), true);
    assert.ok(chip.controls.every((one) => one === 0));
  }
  // Those of the app stay, also if it takes them over at the last moment.
  const theirs = watch('esp32c5');
  theirs.chip.controls[0] = 0x30;
  await theirs.monitor.start();
  theirs.chip.values[1] = 3e9;
  await theirs.monitor.sample();
  const late = watch('esp32c5');
  await late.monitor.start();
  late.chip.values[1] = 3e9;
  late.chip.before = () => { late.chip.controls[0] = 0x10; };
  await late.monitor.sample();
  for (const { chip } of [theirs, late]) assert.equal(chip.touched.some((one) => one[1] === 'clear'), false);
});

// Something happens right after the first counters were cleared, before they are read again.
function afterClear(chip, happens) {
  const { answer } = chip;
  chip.answer = function (text) {
    const said = answer.call(this, text);
    if (this.touched.at(-1)?.[1] === 'clear') {
      chip.answer = answer;
      happens();
    }
    return said;
  };
}

test('counters that were just cleared stay in the hands of this page', async () => {
  for (const target of ['esp32c5', 'esp32p4']) {
    // The chip halts by itself.
    const halts = watch(target);
    await halts.monitor.start();
    await halts.monitor.sample();
    halts.chip.values[1] = 3e9;
    afterClear(halts.chip, () => { halts.chip.state = 'halted'; });
    await halts.monitor.sample();
    halts.chip.state = 'running';
    await halts.monitor.sample();
    const { own, units, samples } = halts.monitor.report();
    assert.deepEqual([own, samples.length], [true, 3]);
    assert.match(samples.at(-1).gap, /nearly full/);
    assert.equal(CacheCounters.between(target, units, ...samples.slice(-2)), null);
    assert.equal(await halts.monitor.stop(), true);
    assert.ok(halts.chip.controls.every((one) => one === 0));

    // The answer to the read is an error, and Stop comes right after it.
    const fails = watch(target);
    await fails.monitor.start();
    fails.chip.values[1] = 3e9;
    afterClear(fails.chip, () => { fails.chip.broken = true; });
    await assert.rejects(fails.monitor.sample(), /could not reach/);
    fails.chip.broken = false;
    assert.equal(await fails.monitor.stop(), true);
    assert.ok(fails.chip.controls.every((one) => one === 0));
  }
  // The app takes over the second register of the P4 in between. The first is still ours.
  const { chip, monitor } = watch('esp32p4');
  await monitor.start();
  chip.values[1] = 3e9;
  afterClear(chip, () => { chip.controls[1] = 0x100; });
  await monitor.sample();
  await monitor.sample();
  assert.equal(monitor.own, true);
  assert.equal(await monitor.stop(), true);
  assert.deepEqual(chip.controls, [0, 0x100]);
  assert.match(monitor.report().problem, /left them on/);
});

test('a start is told only when it is done, and an end in between takes it back', async () => {
  const failed = watch('esp32c5');
  failed.chip.state = 'halted';
  const start = failed.monitor.start();
  assert.equal(failed.monitor.report(), null);
  await assert.rejects(start, /Press Resume first/);
  assert.equal(failed.monitor.report(), null);

  const { chip, esp, monitor } = watch('esp32c5');
  let turn = Promise.resolve();
  esp.ask = (work) => {
    const result = turn.then(work);
    turn = result.catch(() => {});
    return result;
  };
  const all = await Promise.all([monitor.start(), monitor.stop()]);
  assert.deepEqual([all[1], chip.controls[0], monitor.on], [true, 0, false]);
  assert.ok(chip.touched.some((one) => one[1] === 0x30), 'the start did nothing');
});

test('only a register that was read back counts as switched off', async () => {
  for (const [target, place] of [['esp32c5', 0x600c8178], ['esp32p4', 0x3ff1017c], ['esp32p4', 0x3ff102fc]]) {
    const { chip, monitor } = watch(target);
    await monitor.start();
    chip.stuck = place;
    assert.equal(await monitor.stop(), false);
    assert.equal(monitor.own, true);
    assert.match(monitor.report().problem, /may still be on/);
  }
  const { chip, monitor } = watch('esp32c5');
  chip.stuck = 0x600c8178;
  await assert.rejects(monitor.start(), /did not take the new value/);
});

test('samples that nobody asks for do not pile up', async () => {
  const { monitor } = watch('esp32c5');
  await monitor.start();
  for (let index = 0; index < 3001; ++index) await monitor.sample();
  const { samples } = monitor.report();
  assert.equal(samples.length, 2701);
  assert.equal(monitor.report().first, 300);
  assert.match(samples[0].gap, /did not ask/);
});

// The values are from an ESP32-P4 v1.0 that read 2 MB and 1 MB of PSRAM in order, more than its L2 holds.
test('the L2 of the P4 cannot show 100 % misses, and the page says how much it can', () => {
  const caches = (line) => [{ size: 16384, line: 64 }, { size: 65536, line: 64 }, { size: 524288, line }];
  for (const [line, accesses, fills] of [[128, 22937612, 5732868], [64, 14254092, 7125509]]) {
    const most = CacheCounters.most('esp32p4', caches(line), 6);
    assert.ok(Math.abs(most - CacheCounters.misses({ accesses, fills })) < 0.02);
  }
  assert.equal(CacheCounters.most('esp32p4', caches(128), 2), null);
  assert.equal(CacheCounters.most('esp32p4', [null, null, null], 6), null);
  assert.equal(CacheCounters.most('esp32c5', [{ size: 32768, line: 32 }], 1), null);
});
