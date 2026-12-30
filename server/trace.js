// What esp-riscv-trace says about a hardware trace that OpenOCD wrote into a file.
'use strict';
const { run, tools } = require('./crash.js');

// How many calls and instructions the page gets. They are the last ones.
const calls = 300;
const instructions = 1000;
// The statistics of the whole trace name this many PCs, those with the most instructions.
const pcs = 1000;
const everyPc = 40000; // The functions are counted from these. More would be too much text for one answer.
const hot = 200;

const refuse = (message) => Object.assign(new Error(message), { status: 400 });

// The text of the tool without its head, which names the file and the encoder.
const from = (text, start) => text.slice(Math.max(0, text.indexOf(start))).trimEnd();

const tool = (found, what, files, elf, ...more) => run(found, ['-m', 'esp_riscv_trace', what, ...files, '--elf', elf, ...more, '--quiet'], { task: 'read the trace' })
  .catch((error) => {
    if (/No such option:? '?--json/.test(error.message)) throw refuse('The source hotspots need an esp-riscv-trace whose stats command has --json. Version 0.4.0 does not have it.');
    if (/No module named|No such (command|option)/.test(error.message)) throw refuse('This needs esp-riscv-trace 0.4.0 or newer in the Python environment of ESP-IDF.');
    throw error;
  });

// What a table of `stats --json` has about the PCs, the branches and the kinds of instructions.
const tableParts = ['cores', 'instructions', 'distinct_pcs', 'branches', 'kinds', 'mnemonics', 'pcs'];
const pick = (one) => Object.fromEntries(tableParts.filter((key) => one[key] !== undefined).map((key) => [key, one[key]]));
// The functions are counted from all PCs, and only then the list of the PCs is cut.
function wholeTable(one) {
  const functions = new Map();
  for (const { function: name, count } of one.pcs) functions.set(name, (functions.get(name) ?? 0) + count);
  return { ...pick(one), functions: [...functions].map(([name, count]) => ({ function: name, count })), pcs: one.pcs.slice(0, pcs) };
}

// The statistics of the whole trace need a newer esp-riscv-trace, and the trace is still read without them.
async function readTrace(file, elf) {
  const found = tools();
  const [history, code, stats] = await Promise.allSettled([
    tool(found, 'history', [file], elf, '--last', String(calls)),
    tool(found, 'decode', [file], elf, '--last', String(instructions)),
    tool(found, 'stats', [file], elf, '--json', '--top', String(everyPc)).then((text) => JSON.parse(text).tables.filter((one) => Array.isArray(one.pcs)).map(wholeTable)),
  ]);
  for (const one of [history, code]) if (one.status === 'rejected') throw one.reason;
  return { calls: from(history.value, '# history'), code: from(code.value, '# window'), ...(stats.value?.length && { stats: { tables: stats.value } }) };
}

// Every sample ends in the functions of ESP-IDF that stop the trace. They are not the work of the
// app, and would be much of it if the app is idle.
const own = /^ocd_(start|stop)$/;
const ownFile = /\/esp_riscv_trace\/src\//;
function withoutOwn({ shared, profiles, ...rest }) {
  return {
    ...rest, shared, profiles: profiles.map(({ samples, weights, ...one }) => {
      const kept = samples.map((stack, index) => [stack, weights[index]]).filter(([stack]) => !stack.some((frame) => own.test(shared.frames[frame].name)));
      return { ...one, endValue: kept.reduce((sum, [, weight]) => sum + weight, 0), samples: kept.map(([stack]) => stack), weights: kept.map(([, weight]) => weight) };
    }),
  };
}

// How many instructions of one trace ran in each function and below it, and how many there were. The
// callers count too, since the compiler can have put a function into the one that calls it.
async function readFunctions(file, elf) {
  const { shared: { frames }, profiles } = withoutOwn(JSON.parse(await tool(tools(), 'profile', [file], elf, '--format', 'speedscope', '--merge-cores')));
  const functions = new Map();
  let total = 0;
  for (const { samples, weights } of profiles) {
    for (const [index, stack] of samples.entries()) {
      total += weights[index];
      for (const name of new Set(stack.map((frame) => frames[frame].name))) functions.set(name, (functions.get(name) ?? 0) + weights[index]);
    }
  }
  return { functions, total };
}

// Where the instructions in all these files went, as a speedscope file and as the lines with the most
// of them. One of the two is still worth showing if the other fails.
async function readProfile(files, elf) {
  const found = tools();
  const [flame, stats] = await Promise.allSettled([
    tool(found, 'profile', files, elf, '--format', 'speedscope', '--merge-cores').then((text) => withoutOwn(JSON.parse(text))),
    tool(found, 'stats', files, elf, '--json', '--merge-cores', '--top', '1000000').then((text) => {
      const all = JSON.parse(text).tables[0].lines.filter((one) => !ownFile.test(one.file ?? ''));
      if (all.length === 0) throw refuse('The samples hold no line of the app.');
      return { total: all.reduce((sum, one) => sum + one.count, 0), lines: all.slice(0, hot) };
    }),
  ]);
  if (flame.status === 'rejected') throw flame.reason;
  if (flame.value.profiles.every(({ samples }) => samples.length === 0)) throw refuse('The samples hold no code of the app. Let it run and take them again.');
  return { flame: flame.value, ...(stats.status === 'fulfilled' ? { hot: stats.value } : { problem: stats.reason.message }) };
}

module.exports = { readFunctions, readProfile, readTrace, withoutOwn };
