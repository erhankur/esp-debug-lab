// Checks how the instructions of a trace are counted by PC, by function and by branch outcome.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const TraceStats = require('../web/trace-stats.js');
const { readTrace } = require('../server/trace.js');

const frame = '[frame seg=0 off=3199 idx=22725]';
const insn = (pc, name, source, note = '') => [`0x${pc.toString(16).padStart(8, '0')}  ${`${name}()`.padEnd(34)}`, source, frame, note].filter(Boolean).join('  ');
// A loop of a 16-bit and two 32-bit instructions, whose branch goes back three times, then done().
function loop({ header = '# window            instructions=13  omitted=47  ends_at=end_of_trace', eol = '\n' } = {}) {
  const lines = [header];
  for (const taken of [true, true, true, false]) {
    lines.push(insn(0x42000000, 'loop', '/app/main.c:10'), insn(0x42000002, 'loop', '/app/main.c:10'), insn(0x42000006, 'loop', '/app/main.c:11', `# branch=${taken ? 'taken' : 'not_taken'}`));
  }
  lines.push(insn(0x4200000a, 'done', '/app/main.c:20', '# jump next=0x42000100'), '# summary           instructions=60  syncs=1  traps=0  gaps=0');
  return lines.join(eol);
}

test('a loop counts each PC, each function and the way its branch went', () => {
  const { windows: [one], problem } = TraceStats.analyze(loop());
  assert.equal(problem, null);
  assert.deepEqual([one.total, one.rows.length, one.declared, one.omitted, one.endsAt, one.captured, one.partial], [13, 4, 13, 47, 'end_of_trace', 60, false]);
  assert.deepEqual(one.rows.map(({ pc, hits, taken, notTaken }) => [pc, hits, taken, notTaken]), [[0x42000000, 4, 0, 0], [0x42000002, 4, 0, 0], [0x42000006, 4, 3, 1], [0x4200000a, 1, 0, 0]], 'equal counts go by PC');
  assert.deepEqual(one.functions, [{ name: 'loop', hits: 12 }, { name: 'done', hits: 1 }]);
  assert.deepEqual(one.rows.map((row) => row.at), [10, 11, 12, 13], 'the line where each ran last');
  assert.deepEqual([one.rows[0].function, one.rows[0].source], ['loop', '/app/main.c:10']);
  assert.equal(one.rows.reduce((sum, row) => sum + row.hits, 0), one.total);
});

test('CRLF, unknown names, missing places and missing frames are read', () => {
  const text = [
    '# window            instructions=4  omitted=0  ends_at=fault  cause=2  epc=0x2f0071dc',
    '0x2f000010  ?()                               [frame seg=1 off=2]',
    '0x2f000012  operator new(unsigned int)()  /lib/new.cc:5',
    '0x2f000014  ?()',
    '0x2f000016  ?()  # trap next=0x2f000000',
  ].join('\r\n');
  const { windows: [one] } = TraceStats.analyze(text);
  assert.deepEqual([one.total, one.endsAt, one.partial], [4, 'fault', false]);
  assert.deepEqual(one.functions, [{ name: 'Unknown', hits: 3 }, { name: 'operator new(unsigned int)', hits: 1 }]);
  assert.deepEqual(one.rows.find((row) => row.pc === 0x2f000012).source, '/lib/new.cc:5');
  assert.deepEqual(one.rows.find((row) => row.pc === 0x2f000014).source, null);
  assert.equal(one.rows.reduce((sum, row) => sum + row.taken + row.notTaken, 0), 0, 'a trap is no branch');
});

test('markers, summaries and bad lines are not instructions, and gaps are flagged', () => {
  const text = [
    '# window            instructions=5  omitted=10  ends_at=end_of_trace',
    insn(0x1000, 'f', 'a.c:1', '# branch=taken'),
    '--- sync pc=0x00001000 priv=3 [frame seg=1 off=3996 idx=21797] ---',
    '--- trap cause=2 async=0 handler=0x2f000000 epc=0x00001000 tval=0x00000000 ---',
    '--- gap walker_not_anchored x16 ["format 1 with address before first sync, cannot anchor" x12] [frames seg=1 off=3761..4084] ---',
    '--- warning odd "0x00001000 looks wrong" ---',
    '0x1004  no function here',
    insn(0x1000, 'f', 'a.c:1', '# branch=not_taken'),
    '# summary           instructions=0x1000  syncs=1',
  ].join('\n');
  const { windows: [one] } = TraceStats.analyze(text);
  assert.deepEqual([one.total, one.gaps, one.warnings, one.malformed, one.partial, one.captured], [2, 1, 1, 1, true, null]);
  assert.deepEqual(one.rows.map(({ pc, hits, taken, notTaken }) => [pc, hits, taken, notTaken]), [[0x1000, 2, 1, 1]]);
});

test('each window counts by itself, and names its core only when the text does', () => {
  const text = [
    '# window            instructions=2  omitted=0  ends_at=fault',
    insn(0x1000, 'a', ''), insn(0x1000, 'a', ''),
    '# summary           instructions=2',
    '',
    '# core              1  owner=fw',
    '# chip              esp32s31',
    '# window            instructions=1  omitted=0  ends_at=end_of_trace',
    insn(0x1000, 'a', ''),
  ].join('\n');
  const { windows } = TraceStats.analyze(text);
  assert.deepEqual(windows.map(({ number, core, total, rows }) => [number, core, total, rows[0].hits, rows[0].at]), [[1, null, 2, 2, 2], [2, 1, 1, 1, 8]]);
});

test('nothing to count says why, and never counts zeros', () => {
  assert.match(TraceStats.analyze(undefined).problem, /Nothing was traced/);
  assert.match(TraceStats.analyze('').problem, /Nothing was traced/);
  assert.match(TraceStats.analyze('The trace could not be read. No module named esp_riscv_trace').problem, /did not write instructions/);
  assert.match(TraceStats.analyze('# window            instructions=0  omitted=0  ends_at=end_of_trace\n# summary  instructions=0').problem, /no instructions/);
  assert.deepEqual(TraceStats.analyze('').windows, []);
  assert.equal(TraceStats.build({}).whole, null);
});

test('the counts of the whole trace keep their PCs and find them in the shown instructions', () => {
  const stats = { tables: [{
    cores: [0], instructions: 100, distinct_pcs: 3, branches: { taken: 30, not_taken: 10 },
    kinds: { alu: 40, branch: 40, unknown: 20 }, mnemonics: [{ mnemonic: 'beq', count: 40 }, { mnemonic: 'c.addi', count: 40 }, { mnemonic: '<unknown>', count: 20 }],
    pcs: [
      { pc: '0x42000006', function: 'loop', file: '/app/main.c', line: 11, mnemonic: 'beq', size: 4, kind: 'branch', count: 40, taken: 30, not_taken: 10 },
      { pc: '0x42000000', function: 'loop', file: '/app/main.c', line: 10, mnemonic: 'c.addi', size: 2, kind: 'alu', count: 40, taken: 0, not_taken: 0 },
      { pc: '0x40000000', function: '<0x40000000:unresolved>', file: null, line: null, mnemonic: '<unknown>', size: null, kind: 'unknown', count: 20, taken: 0, not_taken: 0 },
    ],
  }] };
  const { whole: [one] } = TraceStats.build({ code: loop(), stats });
  assert.deepEqual(one.rows.map(({ pc, hits, at }) => [pc, hits, at]), [[0x42000000, 40, 10], [0x42000006, 40, 12], [0x40000000, 20, null]]);
  assert.deepEqual(one.functions, [{ name: 'loop', hits: 80 }, { name: 'Unknown', hits: 20 }]);
  assert.deepEqual(one.kinds.map(({ name, hits }) => [name, hits]), [['Arithmetic and logic', 40], ['Branch', 40], ['Not known', 20]]);
  assert.deepEqual([one.branches, one.rows[1].source], [{ taken: 30, notTaken: 10 }, '/app/main.c:11']);
  // The list of the PCs can be cut, so the functions come with counts of their own.
  stats.tables[0].functions = [{ function: 'loop', count: 85 }, { function: 'rare', count: 3 }, { function: '<0x40000000:unresolved>', count: 7 }, { function: '?', count: 5 }];
  assert.deepEqual(TraceStats.build({ code: loop(), stats }).whole[0].functions, [{ name: 'loop', hits: 85 }, { name: 'Unknown', hits: 12 }, { name: 'rare', hits: 3 }]);
  assert.equal(TraceStats.whole({ tables: [{ instructions: 5, lines: [] }] }, ''), null, 'a decoder without the PCs has no whole trace');
});

test('the functions of a trace are counted from all its PCs, also from those that are not listed', async () => {
  Object.assign(process.env, { ESP_DEBUG_LAB_PYTHON: path.join(__dirname, 'esp', 'idf-python.js'), STAND_IN_PCS: '1500' });
  try {
    const { stats: { tables: [one] } } = await readTrace(__filename, __filename);
    assert.deepEqual([one.pcs.length, one.functions.find((it) => it.function === 'spread').count], [1000, 1500]);
  } finally {
    for (const key of ['ESP_DEBUG_LAB_PYTHON', 'STAND_IN_PCS']) delete process.env[key];
  }
});
