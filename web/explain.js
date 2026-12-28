// Finds known problems in what OpenOCD printed, and tells how each came about. The knowledge is
// in problems.json, what stands in OpenOCD's source comes from messages.js, and nothing here
// depends on the page. From a shell, use node web/explain.js openocd.log, and the path of the
// project's sdkconfig after it if there is one.
'use strict';

// Gives the known problems in the order they appeared, each with the steps that worked before
// it and the lines that only follow from it, and the errors and warnings that no entry knows.
// Causes that cannot apply to the chip or the release in the log are left out. Takes the text
// or its lines. `find` is the function of messages.js, and `config` comes from sdkconfig.js. The
// settings of the app make a cause more or less likely, but they never remove one, since the
// chip can hold another app.
function explain(log, { problems, follows, steps, ends, codes, ids }, find = () => null, config = null) {
  const any = (list) => (list?.length ? new RegExp(list.join('|')) : /(?!)/);
  const book = problems.map((problem) => ({ problem, lines: any(problem.lines), follows: any(problem.follows), over: any(problem.over && [problem.over]) }));
  const known = any(problems.flatMap((one) => one.lines));
  const common = any(follows);
  const ways = Object.entries(steps).map(([name, list]) => ({ name, any: any(list.map((one) => one.line)), list: list.map((one) => ({ ...one, line: new RegExp(one.line) })) }));
  const lines = Array.isArray(log) ? log : log.split(/\r?\n/);
  // After a crash OpenOCD prints every register as an error.
  const register = /[:\]] +\w+ += +0x[0-9a-f]+\s*$/i;
  const others = [];
  // A log can hold several runs of OpenOCD, each with its own chip and release.
  const begin = (release, exact) => ({ chip: null, board: null, sure: false, gdb: -1, flash: null, release, exact, found: [], done: Object.fromEntries(ways.map((one) => [one.name, []])) });
  const runs = [begin(null, false)];

  // Remembers the steps that worked. An earlier step means that the work began once more.
  function walk(run, line, at) {
    for (const way of ways) {
      if (!way.any.test(line)) continue;
      const step = way.list.findIndex((one) => one.line.test(line));
      const text = way.list[step].text.replace('$1', way.list[step].line.exec(line)[1] ?? '').replace(' .', '.');
      const done = run.done[way.name];
      if (done.length && done.at(-1).step > step) done.length = 0;
      if (!done.some((one) => one.text === text)) done.push({ step, text, at });
    }
  }

  lines.forEach((line, at) => {
    const start = /Open On-Chip Debugger (?:.*?esp32-(\d{8})(?![-\w])|.*?esp32-(\d{8})|)/.exec(line);
    if (start) runs.push(begin(start[1] ?? start[2] ?? null, start[1] !== undefined));
    const run = runs.at(-1);
    walk(run, line, at);
    if (line.startsWith('Debug')) return;
    const tap = /JTAG tap: (esp32[a-z]*\d*)\.\S+ tap\/device found(?:: 0x[0-9a-f]([0-9a-f]{7})\b)?/i.exec(line);
    // What worked later was no problem. If it fails once more after that, it is a new one.
    for (const one of run.found.filter((two) => !two.solved && two.over.test(line))) {
      one.harmless = one.solved = true;
      const first = run.found.find((two) => two !== one && two.solved && two.problem === one.problem);
      if (!first) continue;
      first.also.push(one.at, ...one.also);
      run.found.splice(run.found.indexOf(one), 1);
    }
    // The name is that of the board file. The ID is from the chip, but the Xtensa chips share one.
    run.board ??= tap?.[1] ?? /\[(esp32[a-z]*\d*)[.\]]/.exec(line)?.[1] ?? null;
    const real = ids[`0${tap?.[2]}`.toLowerCase()];
    if (real && !run.sure) Object.assign(run, { chip: real, sure: true });
    run.chip ??= run.board;
    if (line.includes("accepting 'gdb' connection")) run.gdb = at;

    run.flash ??= Number(/Auto-detected flash bank '\S+\.flash' size (\d+) KB/.exec(line)?.[1]) || null;

    const cause = run.found.findLast((one) => (!one.harmless || one.problem.expected) && (one.follows.test(line) || (common.test(line) && !one.problem.expected && !one.problem.over)));
    const entry = known.test(line) && book.find((one) => one.lines.test(line));
    const before = entry && run.found.find((one) => one.problem === entry.problem && !one.solved);
    const last = run.found.findLast((one) => !one.problem.expected);
    if (cause || before) {
      const one = before || cause;
      // Some lines are normal once for each connection of GDB, but not twice.
      if (before && one.problem.expected === 'once' && run.gdb >= 0 && (one.also.at(-1) ?? one.at) > run.gdb) one.harmless = false;
      // Some helpers say why they failed only after a more general error.
      if (entry && one === last && entry.problem.replaces === one.problem.id) Object.assign(one, entry);
      one.also.push(at);
    } else if (entry && last && entry.problem.replaces === last.problem.id) {
      Object.assign(last, entry);
      last.also.push(at);
    } else if (entry) run.found.push({ ...entry, run, at, also: [], harmless: Boolean(entry.problem.expected), done: Object.fromEntries(Object.entries(run.done).map(([name, list]) => [name, [...list]])) });
    else if (/^\W*(Error|Warn) *:/.test(line) && !register.test(line)) others.push({ at, run });
  });

  // What the source says about a line, with a code in plain words where there are some.
  function origin(at, run) {
    const found = find(lines[at], run.release, run.exact);
    return found?.code ? { ...found, code: { ...found.code, means: codes[found.code.name] ?? '' } } : found;
  }
  // A text that came again and again, perhaps with other numbers, stands here once.
  function group() {
    const texts = new Map();
    for (const { at, run } of others) {
      const text = lines[at].trim().replace(/: \d+ \d+ (?=\S+\.c:)/, ': ');
      const kind = text.replace(/\d+/g, '');
      if (texts.has(kind)) texts.get(kind).times++;
      else texts.set(kind, { at, text, times: 1, origin: origin(at, run) });
    }
    return [...texts.values()];
  }
  // The middle of a sentence keeps the capital of a name only.
  const inside = (title) => title.replace(/^(The|A|Another|No|Flash|Application) /, (word) => word.toLowerCase());

  // Compares one cause with the settings.
  const names = { octal: 'octal flash turned', partitionTable: 'the partition table at', flashSize: 'a flash size of', flashMode: 'the flash mode', cores: 'FreeRTOS on', sleep: 'automatic light sleep turned', protection: 'memory protection turned' };
  function weigh(cause, run) {
    if (!config || (run.chip && run.chip !== config.target)) return cause;
    for (const [name, { fits, against }] of Object.entries(cause.config ?? {})) {
      const value = config[name];
      if (value === null) continue;
      const has = [names[name], value].filter(Boolean).join(' ');
      if (new RegExp(fits).test(value)) return { ...cause, fits: true, setting: `Your sdkconfig fits this. It has ${has}.` };
      if (against && new RegExp(against).test(value)) return { ...cause, fits: false, setting: `Your sdkconfig speaks against this. It has ${has}.` };
    }
    return cause;
  }
  const rank = ({ fits }) => (fits === undefined ? 1 : fits ? 0 : 2);

  // What the settings say about the log itself.
  function compare() {
    if (!config) return [];
    const { target, flashSize } = config;
    const seen = runs.filter((one) => one.chip);
    if (seen.length === 0) return [{ text: `The log does not name its chip, so check that it is an ${target}, as in the sdkconfig.` }];
    const same = seen.filter((one) => one.chip === target);
    if (same.length === 0) {
      const { chip, sure } = seen.at(-1);
      return [{ fits: false, text: sure ? `The sdkconfig is for the ${target}, but the chip is an ${chip}. So the sdkconfig is not used.`
        : `The sdkconfig is for the ${target}, but OpenOCD was started for the ${chip}. One of them is wrong, so the sdkconfig is not used.` }];
    }
    const flash = same.findLast((one) => one.flash)?.flash;
    return [
      { fits: true, text: same.at(-1).sure ? `The chip is an ${target}, as in the sdkconfig.` : `OpenOCD was started for the ${target}, as in the sdkconfig.` },
      ...(flash && parseInt(flashSize, 10) * 1024 > flash ? [{ fits: false, text: `The app was built for ${flashSize} of flash, but OpenOCD found only ${flash / 1024}MB.` }] : []),
    ];
  }
  // A wrong board file is told for every log, also without an sdkconfig.
  const boards = () => runs.filter((one) => one.sure && one.board !== one.chip).slice(-1)
    .map(({ board, chip }) => ({ fits: false, text: `OpenOCD was started for the ${board}, but the chip is an ${chip}. Start it with a board file of the ${chip}.` }));

  function tell({ problem, at, also, harmless, done, run }) {
    const end = ends.find((one) => also.some((line) => new RegExp(one.line).test(lines[line])));
    const helper = problem.steps.includes('helper');
    return {
      problem, at, also, harmless,
      headline: end && !harmless ? `${end.text}, because ${inside(problem.title)}` : problem.title,
      steps: problem.steps.flatMap((name) => done[name]).sort((one, other) => one.at - other.at).map((one) => ({ text: run.sure ? one.text.replace(run.board, run.chip) : one.text, at: one.at })),
      // Only a log of level 3 has the steps of the helper.
      brief: helper && !/^\W*(Error|Warn) *: \d+ \d+ \S+\.c:\d+ /.test(lines[at]),
      origin: origin(at, run),
      causes: (problem.causes ?? []).filter(({ chips, fixed }) => (!chips || !run.chip || chips.includes(run.chip)) && (!fixed || !run.release || run.release < fixed))
        .map((one) => weigh(one, run)).sort((one, other) => rank(one) - rank(other)),
    };
  }
  return {
    chip: runs.find((one) => one.chip)?.chip ?? null,
    release: runs.find((one) => one.release)?.release ?? null,
    notes: [...boards(), ...compare()],
    problems: runs.flatMap((run) => run.found.map(tell)),
    others: group(),
  };
}

// The sentences about the source, for the page and the shell.
explain.code = ({ code }) => `${code.stub ? 'The flash helper reported' : 'OpenOCD gives the code'} ${code.value}, which is ${code.name}.${code.means ? ` ${code.means}` : ''}`;
explain.place = ({ places, file, name, when, after }) => (places > 1 ? `${places} functions of OpenOCD print this. A log of level 3 names the one.`
  : `${name}() in ${file} prints this${when ? ` when ${when}` : ''}${after ? `, after ${after}` : ''}.`);
explain.brief = 'With -d3, OpenOCD also prints how far the helper came.';

if (typeof module !== 'undefined') {
  module.exports = explain;
  if (require.main === module) {
    const fs = require('node:fs');
    const load = (name) => JSON.parse(fs.readFileSync(`${__dirname}/${name}.json`, 'utf8'));
    const book = load('problems');
    const lines = fs.readFileSync(process.argv[2] ?? 0, 'utf8').split(/\r?\n/);
    const config = process.argv[3] ? require('./sdkconfig.js')(fs.readFileSync(process.argv[3], 'utf8')) : null;
    const found = explain(lines, book, require('./messages.js')(load('messages')), config);
    const source = (origin) => {
      if (origin?.code) console.log(`    ${explain.code(origin)}`);
      if (origin) console.log(`    ${explain.place(origin)}${origin.link ? `\n    ${origin.link}` : ''}`);
    };
    console.log(`Chip ${found.chip ?? 'unknown'}, OpenOCD ${found.release ?? 'unknown'}`);
    for (const { text } of found.notes) console.log(text);
    for (const { problem, headline, steps, brief, origin, at, also, harmless, causes } of found.problems) {
      console.log(`\n${harmless ? 'Can be ignored. ' : ''}${headline}`);
      if (harmless) {
        console.log(`  line ${at + 1}  ${lines[at].trim()}\n  ${problem.harmless}`);
        continue;
      }
      console.log('');
      for (const step of steps) console.log(`  ✓ ${step.text} (line ${step.at + 1})`);
      console.log(`  ✗ ${lines[at].trim()} (line ${at + 1})`);
      source(origin);
      if (also.length) console.log(`  Line ${also.map((one) => one + 1).join(', ')} only ${also.length === 1 ? 'follows' : 'follow'} from this.`);
      if (brief) console.log(`  ${explain.brief}`);
      console.log(`\n  ${problem.means}`);
      if (causes.length) console.log('\n  Possible causes');
      causes.forEach((one, index) => {
        console.log(`  ${index + 1}. ${one.cause}\n     ${one.try}${one.setting ? `\n     ${one.setting}` : ''}`);
        for (const link of [...(one.issues ?? []).map((number) => book.source + number), ...(one.links ?? [])]) console.log(`     ${link}`);
      });
      if (problem.check) console.log(`\n  To find out more\n  ${problem.check}`);
      if (problem.around) console.log(`\n  Until then\n  ${problem.around}`);
    }
    if (found.others.length) console.log(`\n${found.problems.length ? 'Other errors and warnings' : 'No known problem was found. Errors and warnings'}`);
    for (const { at, text, times, origin } of found.others) {
      console.log(`  line ${at + 1}  ${text}${times > 1 ? ` (${times} times)` : ''}`);
      source(origin);
    }
  }
}
