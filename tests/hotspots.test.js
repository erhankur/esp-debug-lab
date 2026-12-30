// The list of suspects from samples that are made up here, where it is known who is to blame.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { Esp } = require('../server/esp.js');
const { countCalls, rank, takeSuspects } = require('../server/hotspots.js');
const FakeCache = require('./esp/cache.js');
const Hotspots = require('../web/hotspots.js');

const sample = (fills, functions, accesses = 100000) => ({ fills, accesses, total: 1000, functions: new Map(Object.entries(functions)) });

test('a function that ran while the cache missed comes first', () => {
  const samples = Array.from({ length: 20 }, (_, index) => (index % 4 === 0
    ? sample(1500 + index, { app: 1000, scan: 400, read: 150, tick: 1, idle: 100 }) : sample(index % 3, { app: 1000, idle: 500, table: 300 })));
  const [first, second, ...others] = rank(samples);
  assert.deepEqual([first.name, second.name].sort(), ['read', 'scan']);
  assert.ok(first.score > 0.9 && others.every((one) => one.score < 0.1), JSON.stringify(others));
});

test('without misses or without a difference nobody is to blame', () => {
  assert.deepEqual(rank([sample(0, { app: 1000 }), sample(0, { app: 900 })]), []);
  assert.deepEqual(rank([sample(100, { app: 1000 }), sample(100, { app: 1000 })]), []);
  assert.deepEqual(rank([sample(100, {}), { ...sample(5, {}), total: 0 }]), []);
});

test('a function that is counted again keeps its suspicion and no old number', () => {
  const fills = { middle: 5, least: 5, most: 5 };
  const other = { name: 'other', address: 2 };
  const list = [{ name: 'one', address: 1, share: 0.2, score: 0.7, calls: 10, why: null, fills, reads: fills, code: fills }, other];
  assert.deepEqual(Hotspots.add(list, { name: 'one', address: 1, calls: 0, why: 'quiet' }), [other, { name: 'one', address: 1, share: 0.2, score: 0.7, calls: 0, why: 'quiet' }]);
  assert.equal(Hotspots.add([], { name: 'new', address: 3 }).length, 1);
});

// A session whose chip answers for the counters. `special` gets the scripts of the search.
function session(special) {
  const chip = new FakeCache('esp32c5');
  const sent = [];
  const esp = new Esp({});
  Object.assign(esp, {
    target: 'esp32c5', points: { list: [], watched: 0 }, collect() {}, quiet: async () => {}, look: async () => ({ running: true }),
    send: (text) => {
      sent.push(text);
      return text.includes('debug_reason') ? special(text) : Promise.resolve(chip.answer(text) ?? '0 ');
    },
  });
  return { chip, esp, sent };
}

// Runs a script of the search in a real Tcl, with a chip that is made up. `mode` says what goes wrong.
function inTcl(script, mode) {
  const chip = `
set mode ${mode}; set at {}; set run 1; set waits 0; set reason debug-request; set past 0; set reads 0; set crashed 0; set clock 0
proc target {x} { return cpu }
proc cpu {x} { return $::reason }
proc after {t} { if {$::mode eq "crashInTrace"} { set ::run 0; set ::crashed 1; set ::reason exception-catch } }
proc halt {} { if {$::run} { set ::run 0; set ::reason debug-request } }
proc ms {} { return [incr ::clock] }
proc bp {at args} { if {$::mode eq "noPoint"} { error full }; set ::at $at }
proc rbp {at} { if {$::mode eq "stuckPoint" && $::waits == 2} { error stuck }; set ::at {} }
proc esp {args} {}
proc resume {} { if {$::mode eq "noResume" && $::waits == 2} { error fail }; if {$::crashed} { set ::past 1 }; set ::run 1 }
proc wait_halt {t} {
  if {$::mode eq "quiet" || ($::mode eq "slow" && $::waits == 1)} { error timeout }
  incr ::waits; set ::run 0; set ::reason breakpoint
  if {$::waits == 2 && $::mode in {crash crashUnreadable}} { set ::reason exception-catch; set ::crashed 1 }
}
proc reg {what} {
  if {$::mode eq "crashUnreadable" && $::crashed} { error unreadable }
  if {$what eq "pc"} { return [list pc = $::at] }
  if {$what eq "sp"} { return [list sp = [expr {$::mode eq "deeper" && $::waits == 2 ? 200 : 400}]] }
  return {ra = 0x42000050}
}
proc read_memory {args} { return [lrepeat 10 [incr ::reads]] }
set bad [catch {${script}} answer]
puts [list $bad $answer $run $at $past]`;
  return execFileSync('tclsh', [], { input: chip, encoding: 'utf8' }).trim();
}

const tcl = { skip: spawnSync('tclsh', [], { input: '' }).error ? 'there is no tclsh here' : false };

test('a search goes on only from its own halt, and leaves no breakpoint behind it', tcl, async () => {
  let script;
  const { esp } = session(async (text) => {
    script = text;
    return '0 quiet';
  });
  await countCalls(esp, 0x42000000);
  const numbers = `{${[...Array(10).fill(1), ...Array(10).fill(2)].join(' ')}}`;
  // Whether it failed, the answer, whether the chip runs, the breakpoint that is left, and whether a crash was run past.
  const expected = {
    normal: `0 ${numbers} 1 {} 0`, deeper: `0 ${numbers} 1 {} 0`, quiet: '0 quiet 1 {} 0', slow: '0 slow 1 {} 0', noPoint: '1 full 1 {} 0',
    stuckPoint: '1 stuck 0 0x42000050 0', crash: '0 stopped 0 {} 0', crashUnreadable: '0 stopped 0 {} 0', noResume: '1 fail 0 {} 0',
  };
  for (const [mode, said] of Object.entries(expected)) assert.equal(inTcl(script, mode), said, mode);

  const other = session(async (text) => {
    script = text;
    return '0 stopped';
  });
  other.esp.record = async () => ({ failed: false, answer: '' });
  await takeSuspects(other.esp, true);
  assert.equal(inTcl(script, 'normal'), `0 ${numbers} 1 {} 0`);
  assert.equal(inTcl(script, 'crashInTrace'), '0 stopped 0 {} 0');
});

test('nothing is sent after OpenOCD did not answer in time, and the reader hears what may be left', async () => {
  for (const work of [countCalls, (esp) => takeSuspects(esp, true)]) {
    const { chip, esp, sent } = session(() => new Promise(() => {}));
    esp.within = (promise) => Esp.prototype.within.call(esp, promise, 30);
    esp.record = async (text) => {
      sent.push(text);
      return { failed: false, answer: '' };
    };
    await assert.rejects(work(esp, 0x42000000), /did not answer in time.*may still be on/);
    assert.match(sent.at(-1), /debug_reason/);
    assert.equal(chip.controls[0], 0x30);
  }
});

test('a count that OpenOCD could not finish says how the chip stands', async () => {
  const { esp } = session(async () => '1 stuck');
  esp.look = async () => ({ running: esp.points.list.length === 0 });
  esp.lookForPoints = async () => { esp.points = { list: [{}], watched: 0 }; return esp.points; };
  await assert.rejects(countCalls(esp, 0x42000000), /stuck\. The target was left halted\. A breakpoint is still set\.$/);
});
