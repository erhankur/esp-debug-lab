#!/usr/bin/env node
// Stands for the Python of ESP-IDF with its crash tools. It says what it was given.
'use strict';
const fs = require('node:fs');
const options = process.argv.slice(2);
if (options[0].endsWith('tasks.py')) {
  if (process.env.STAND_IN_TASKS) console.log(process.env.STAND_IN_TASKS);
} else if (options[0].endsWith('blocks.py')) {
  // Every block gets a type that says how it was given.
  const { blocks, variables } = JSON.parse(fs.readFileSync(options[3], 'utf8'));
  console.log(JSON.stringify(Object.fromEntries(blocks.map((one) => [one[0], { type: `${one[1]} ${one[2]} ${variables.map(([name]) => name)}` }]))));
} else if (options[1] === 'esp_coredump') {
  const kind = options[options.indexOf('-t') + 1];
  const core = fs.readFileSync(options[options.indexOf('-c') + 1]);
  if (kind === 'b64' && core.toString().startsWith('d3Jvbmc')) {
    console.log('espcoredump.py v1.19.0');
    console.error('ERROR: No analysis was made. The ELF file does not match the core dump');
    process.exit(1);
  }
  if (options.includes('info_corefile')) {
    if (kind === 'elf' && core.includes('ESP_RISCV_TRACE')) process.exit(1);
    console.log(`espcoredump.py v1.19.0\nTasks, <1> captured\nCore dump of ${core.length} bytes in ${kind}`);
    process.exit();
  }
  console.error('NOTE: this is for nobody');
  const tasks = [{ name: '<b>main</b>', crashed: true, registers: { pc: '0x40800dbe', mcause: 'not_available' }, frames: [{ pc: '0x40800dbe', function: 'app_main', file: 'main/main.c', line: 3 }, { pc: '0x00000004' }] }, { name: 'IDLE', tcb: '0x40803100', crashed: false, registers: {}, frames: [] }];
  const site = (pc) => ({ pc, function: 'app_main', file: 'main/main.c', line: 3 });
  const history = [{ kind: 'call', site: site('0x40800dbe'), dest: { pc: '0x40000020' } }, { kind: 'loop', body: [{ kind: 'call', site: site('0x40800dbc'), dest: { pc: '0x40000010' } }] }, { kind: 'fault', site: { pc: '0x00000004' }, dest: site('0x40800dbc') }];
  const origin = [{ register: 'ra', kind: 'loaded', value: '0x00000004', address: '0x40801000', site: site('0x40800dbe') }, { register: 'a0', kind: 'set', crossed: ['interrupt'], site: site('0x40800dbc') }, { register: 'sp', kind: 'unknown', site: site('0x40800dbc') }];
  // The trace is not sure of the second caller, so those behind it do not count.
  const stack = [{ site: site('0x40800dbc'), returns_to: '0x40800dbe' }, { site: site('0x40800dbe'), returns_to: '0x40800dc0', unsure: true }, { site: site('0x40800dbe'), returns_to: '0x40800dc0' }];
  const report = { tasks, trace: core.includes('ESP_RISCV_TRACE') ? { status: 'decoded', cores: [{ crashed: true, anchor: 'match', history, origin, stack }] } : null };
  fs.writeFileSync(options[options.indexOf('--json') + 1], JSON.stringify(report));
  if (options.includes('-s')) fs.writeFileSync(options[options.indexOf('-s') + 1], `ELF of ${core}`);
  // The pc is the first register of the first note.
  console.log(`espcoredump.py v1.19.0\n\nCrash: ${kind === 'elf' ? `<b>core</b> at 0x${core.readUInt32LE(52 + 32 * core.readUInt16LE(44) + 12 + 8 + 72).toString(16)}` : `text ${core.toString('base64').length}`}\nCalled from:\n  app_main()`);
} else if (options[1] === 'esp_riscv_trace') {
  const [, , what, file] = options;
  if (process.env.STAND_IN_OLD) {
    console.error('/nothing/python: No module named esp_riscv_trace');
    process.exit(1);
  }
  const files = options.slice(3, options.indexOf('--elf')).length;
  if (what === 'profile') {
    // The search for hotspots reads one file, and app_main works only in some of them.
    if (/stop( busy)?$/.test(fs.readFileSync(file, 'utf8')) && process.env.STAND_IN_SEARCH) {
      const works = fs.readFileSync(file, 'utf8').endsWith('busy');
      console.log(JSON.stringify({ shared: { frames: [{ name: 'app_main' }, { name: 'idle' }, { name: '[interrupt 20]' }] }, profiles: [{ samples: [[0, 2], [0], [1]], weights: works ? [5, 85, 10] : [0, 0, 100] }] }));
      process.exit();
    }
    const frames = ['app_main', '<b>work</b>', 'rest', 'ocd_stop'].map((name) => ({ name }));
    console.log(JSON.stringify({ name: 'made', shared: { frames }, profiles: [{ type: 'sampled', name: 'cores 0', unit: 'none', startValue: 0, endValue: 1000 * files, samples: [[0], [0, 1], [0, 2], [3]], weights: [10, 70, 20, 900].map((one) => one * files) }] }));
    process.exit();
  }
  if (what === 'stats') {
    if (process.env.STAND_IN_TEXT) {
      console.error('Error: No such option: --json');
      process.exit(1);
    }
    const line = (name, file, count) => ({ function: name, file, line: 7, count: count * files });
    // Newer versions also count the PCs of the whole trace.
    const pc = (at, name, mnemonic, kind, count, taken = 0) => ({ pc: `0x${at.toString(16)}`, function: name, file: name === 'app_main' ? '/app/main.c' : null, line: name === 'app_main' ? 3 : null, mnemonic, size: 2, kind, count, taken, not_taken: kind === 'branch' ? count - taken : 0 });
    console.log(JSON.stringify({ tables: [{
      cores: [0], instructions: 1000 * files, lines: [line('ocd_stop', '/idf/components/esp_riscv_trace/src/esp_riscv_trace_ocd.c', 900), line('<b>work</b>', '/app/main.c', 70), line('rest', null, 30)],
      distinct_pcs: 3, branches: { taken: 400, not_taken: 200 }, kinds: { alu: 300, branch: 600, unknown: 100 },
      mnemonics: [{ mnemonic: 'c.bnez', count: 600 }, { mnemonic: 'c.addi', count: 300 }, { mnemonic: '<img src=x>', count: 100 }],
      pcs: [pc(0x40800dc0, '<b>work</b>', 'c.bnez', 'branch', 600, 400), pc(0x40800dbe, 'app_main', 'c.addi', 'alu', 300), pc(0x40800dc4, '<0x40800dc4:unresolved>', '<img src=x>', 'unknown', 100),
        ...Array.from({ length: Number(process.env.STAND_IN_PCS ?? 0) }, (_, at) => pc(0x42000000 + 2 * at, 'spread', 'c.addi', 'alu', 1))].slice(0, Number(process.argv[process.argv.indexOf('--top') + 1])),
    }] }));
    return; // An exit here would cut a long answer.
  }
  if (what === 'decode') {
    // The last instructions of a loop, with a gap in it and a function of markup.
    const work = (outcome) => `0x40800dc0  <b>work</b>()  /app/<i>main</i>.c:7  # branch=${outcome}`;
    console.log([`# esp-riscv-trace ${what}`, `# window <b>${fs.readFileSync(file, 'utf8')}</b>  instructions=6  omitted=994  ends_at=end_of_trace`,
      `0x40800dbe  app_main()  /app/main.c:3 ${'long '.repeat(40)}`, work('taken'), '0x40800dbe  app_main()  /app/main.c:3', work('not_taken'),
      '--- gap untraced "the trace lost some" ---', '0x40800dc4  ?()', work('taken'), '# summary           instructions=1000  syncs=1  traps=0  gaps=1'].join('\n'));
    process.exit();
  }
  console.log(`# esp-riscv-trace ${what}\n# ${what === 'history' ? 'history' : 'window'} <b>${fs.readFileSync(file, 'utf8')}</b>\n0x40800dbe  app_main() ${'long '.repeat(40)}`);
} else {
  process.stdout.write(`0x42000000 in broken ()\n${fs.readFileSync(0, 'utf8').split('\n')[0]} for ${options[3]}\n`);
}
