// Explains a crash with Espressif's own tools, esp-coredump and esp-idf-panic-decoder. They come
// with ESP-IDF. ESP Debug Lab only brings them what they read. For a halted chip that is a core
// dump file, which it makes from the RAM of the chip.
'use strict';
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const refuse = (message) => Object.assign(new Error(message), { status: 400 });

// The numbers of the chips in a core dump, from esp_chip_info.h of ESP-IDF.
const numbers = { esp32c3: 5, esp32c2: 12, esp32c6: 13, esp32h2: 16, esp32p4: 18, esp32c61: 20, esp32c5: 23, esp32h21: 25, esp32h4: 28, esp32s31: 32 };
const versionNote = 'ESP_CORE_DUMP_INFO'; // The name of the note that has them.

// The parts of a core dump with this type, which is an ELF file. The file can come from anywhere, so
// nothing is read behind its end.
function* partsIn(core, type) {
  if (core.length < 52 || core.readUInt32BE(0) !== 0x7f454c46) return;
  const [table, count] = [core.readUInt32LE(28), core.readUInt16LE(44)];
  for (let at = table; at < table + count * 32 && at + 32 <= core.length; at += 32) {
    if (core.readUInt32LE(at) !== type) continue;
    const from = core.readUInt32LE(at + 4);
    yield { address: core.readUInt32LE(at + 8), bytes: core.subarray(from, from + core.readUInt32LE(at + 16)) };
  }
}

function* notesIn(core) {
  for (const { bytes: notes } of partsIn(core, 4)) {
    for (let place = 0; place + 12 <= notes.length;) {
      const [name, size] = [notes.readUInt32LE(place), notes.readUInt32LE(place + 4)];
      const content = place + 12 + name + (-name & 3);
      // Some versions of ESP-IDF count the zeros that fill up the name.
      yield { name: notes.toString('latin1', place + 12, place + 12 + name).replace(/\0+$/, ''), content: notes.subarray(content, content + size) };
      place = content + size + (-size & 3);
    }
  }
}

// The pieces of RAM in a core dump, in the order of the file. The buffers of the hardware trace come last
// and can be there twice, so they are left out.
function ramIn(core) {
  const pieces = [...partsIn(core, 1)];
  const trace = [...notesIn(core)].find((one) => one.name === 'ESP_RISCV_TRACE')?.content;
  for (let at = 80; trace && at + 24 <= trace.length; at += 44) {
    const last = pieces.findLastIndex(({ address, bytes }) => address === trace.readUInt32LE(at + 16) && bytes.length === trace.readUInt32LE(at + 20));
    if (last >= 0) pieces.splice(last, 1);
  }
  return pieces;
}

// The chip that a core dump file is from, or null. The file is an ELF file or, as ESP-IDF writes it into
// flash, has a small head in front of one. esp-coredump would look for a chip on the serial ports if the
// file does not name it, so it is never asked without this.
function chipOf(core) {
  const isElf = core.length > 8 && core.readUInt32BE(0) === 0x7f454c46;
  const about = isElf ? [...notesIn(core)].find((one) => one.name === versionNote)?.content : core.subarray(4);
  if (!about || about.length < 4) return null;
  return Object.keys(numbers).find((one) => numbers[one] === about.readUInt32LE(0) >>> 16) ?? null;
}

// The registers of each task by the address of the task. The report has only those of the crashed one.
const order = ['pc', 'ra', 'sp', 'gp', 'tp', 't0', 't1', 't2', 's0', 's1', 'a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10', 's11', 't3', 't4', 't5', 't6'];
const savedRegisters = (core) => new Map([...notesIn(core)].filter(({ name, content }) => name === 'CORE' && content.length >= 72 + order.length * 4)
  .map(({ content }) => [content.readUInt32LE(24), order.map((name, index) => ({ name, value: content.readUInt32LE(72 + index * 4) }))]));

const words = (...all) => {
  const bytes = Buffer.alloc(all.length * 4);
  all.forEach((one, index) => bytes.writeUInt32LE(one, index * 4));
  return bytes;
};
const filled = (bytes) => Buffer.concat([bytes, Buffer.alloc(-bytes.length & 3)]);
const note = (name, type, content) => {
  const text = Buffer.from(`${name}\0`);
  return Buffer.concat([words(text.length, content.length, type), filled(text), filled(content)]);
};

// A core dump file as ESP-IDF writes it, with one piece of RAM. The crashed task is the first of the
// tasks. The first 32 registers that ESP-IDF saves of a task have the order that the file wants.
function makeCore({ chip, ram, address, tasks, parts, interrupts, hash, details, trace, revision }) {
  const status = ({ task, registers }) => {
    const bytes = Buffer.alloc(204);
    bytes.writeUInt32LE(task, 24);
    registers.copy(bytes, 72);
    return note('CORE', 1, bytes);
  };
  const about = Buffer.alloc(72);
  about.writeUInt32LE(numbers[chip] * 65536 + 0x0104, 0); // The version of this kind of file.
  about.write(hash, 4, 64);
  const notes = Buffer.concat([
    ...tasks.map(status), note(versionNote, 8266, about),
    ...(revision === null ? [] : [note('ESP_CHIP_REV', 8266, words(revision))]),
    ...(details ? [note('ESP_PANIC_DETAILS', 679, Buffer.from(details))] : []),
    note('EXTRA_INFO', 677, words(tasks[0].task, interrupts)),
    ...(trace ? [note('ESP_RISCV_TRACE', 680, trace.note)] : []),
  ]);
  const pieces = [...(trace?.buffers ?? []), ...parts]; // The trace counts its buffers from the first part.
  const start = 52 + (2 + pieces.length) * 32;
  const head = Buffer.alloc(52);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]).copy(head);
  // A core file for RISC-V. The table of its parts follows this head.
  for (const [place, value] of [[16, 4], [18, 243], [20, 1], [28, 52], [40, 52], [42, 32], [44, 2 + pieces.length], [46, 40]]) head.writeUInt16LE(value, place);
  return Buffer.concat([
    head, words(4, start, 0, 0, notes.length, notes.length, 0, 4),
    words(1, start + notes.length, address, address, ram.length, ram.length, 6, 4),
    // The tools want a part for each stack and each buffer. Its bytes are in the RAM that follows.
    ...pieces.map((one) => words(1, start + notes.length + one.address - address, one.address, one.address, one.size, one.size, 6, 4)), notes, ram,
  ]);
}

// The hardware trace of the app, which the panic handler of ESP-IDF stopped and described in RAM.
// The layouts are in esp_riscv_trace_snapshot.h and esp_riscv_trace_coredump.c. It is null if there
// is none, and `open` if the panic handler did not finish it, so that nobody knows where it ends.
function traceOf({ ram, address, core }, symbols) {
  const symbol = symbols.find((one) => one.name === 'g_esp_riscv_trace_snapshot');
  const part = (place, size) => (place >= address && place + size <= address + ram.length ? ram.subarray(place - address, place - address + size) : null);
  const about = symbol && part(symbol.address, 32);
  // The magic, the version and the sizes of the two descriptors, of the hash and of the parameters.
  if (!about || about.toString('latin1', 0, 4) !== 'RVTS' || about[24] !== 1 || about[26] !== 32 || about[27] !== 36 || about[30] !== 32 || about[31] !== 28) return null;
  const count = about[28];
  const cores = count > 0 && count <= 2 && part(about.readUInt32LE(8), count * 36);
  const hash = part(about.readUInt32LE(12), 32);
  const parameters = part(about.readUInt32LE(16), 28);
  if (!cores || !hash || !parameters) return null;
  const all = Array.from({ length: count }, (_, index) => cores.subarray(index * 36, index * 36 + 36))
    .map((one) => ({ one, id: one[24], state: one[25], place: one.readUInt32LE(0), size: one.readUInt32LE(4), head: one.readUInt32LE(8) }));
  const [capturing, frozen] = [2, 4];
  const own = all.find(({ id }) => id === core);
  if (own?.state === capturing) return { open: true };
  // A trace that was stopped before the crash says nothing about it.
  const good = all.filter(({ one, state, place, size, head }) => state === frozen && one[31] === 1 && size > 0 && head <= size && part(place, size));
  const panic = 2;
  if (about[29] !== panic || about.readUInt32LE(4) % 2 || !good.includes(own) || new Set(good.map(({ id }) => id)).size < good.length) return null;
  const head = Buffer.alloc(80);
  about.copy(head, 0, 0, 8);
  about.copy(head, 8, 20, 24);
  Buffer.from([about[24], about[25], 80, 44, good.length, panic, 32, 28]).copy(head, 12);
  hash.copy(head, 20);
  parameters.copy(head, 52);
  const records = good.map(({ one, id, state, place, size, head: end }, index) => Buffer.concat([
    Buffer.from([id, state, ...one.subarray(26, 30), 0, ...one.subarray(31, 35), 0]),
    words(2 + index, place, size, size, end, one.readUInt32LE(12), one.readUInt32LE(16), one.readUInt32LE(20)),
  ]));
  return { note: Buffer.concat([head, ...records]), buffers: good.map(({ place, size }) => ({ address: place, size })) };
}

// The core dump of a chip that stands still in a crash, from what Esp.crash gives. A chip that was halted
// without a crash has no `frame`, so its registers count. It also has, for more than
// the crashed task, what readTasks gives. `left` counts the tasks that FreeRTOS knows and that are
// not in it, and is null if nobody knows.
function coreOf({ chip, ram, address, frame, core, live = [] }, symbols, hash, trace = null, { tasks, total, revision = null } = {}) {
  // ESP-IDF has some variables once and some for each core.
  const word = (name, of = 0, size = 4) => {
    const symbol = symbols.find((one) => one.name === name);
    const place = symbol && symbol.size >= (of + 1) * size ? symbol.address + of * size - address : -1;
    return place >= 0 && place + size <= ram.length ? ram.readUIntLE(place, size) : 0;
  };
  const text = (place, most) => {
    const from = place - address;
    if (from < 0 || from >= ram.length) return '';
    const piece = ram.subarray(from, from + most);
    const end = piece.indexOf(0);
    return piece.subarray(0, end < 0 ? piece.length : end).toString();
  };
  if (!numbers[chip]) throw refuse(`ESP Debug Lab does not know how a core dump of the ${chip} looks.`);
  const task = word('pxCurrentTCBs', core);
  if (task === 0) throw refuse('The app crashed before its first task ran. The registers and the code show the place.');
  // The chip has the hash of its own app, so the tool can refuse the ELF file of another one.
  const own = hash ? text(hash.address, hash.size) : '';
  // The task watchdog gives the frame of the task, although it is an interrupt itself.
  const interrupts = word('g_twdt_isr', 0, 1) ? 0 : word('port_uxInterruptNesting', core);
  const inside = (from, to) => from >= address && from < to && to <= address + ram.length;
  const saved = (place) => (inside(place, place + 128) ? { from: place, registers: ram.subarray(place - address, place - address + 128) } : null);
  const crashed = frame ? saved(frame) : live[core] && { from: live[core].readUInt32LE(8), registers: live[core] };
  if (!crashed) throw refuse('The memory of the crashed app does not look as expected.');
  const known = (tasks ?? []).filter((one) => one.task !== task);
  const good = known.flatMap((one) => {
    const framed = (place) => (place % 16 === 0 && place >= one.stack && place + 128 <= one.end ? saved(place) : null);
    // FreeRTOS keeps the registers of a task on its stack while it waits or an interrupt runs in its
    // place. A task that another core just runs has only old ones there, so it gets those of the core,
    // or those from before the panic handler if that core is in it too.
    const on = [0, 1].findIndex((index) => index !== core && word('pxCurrentTCBs', index) === one.task);
    let found = null;
    if (on < 0 || word('port_uxInterruptNesting', on)) found = framed(one.top);
    else if (live[on]) {
      const sp = live[on].readUInt32LE(8);
      const [above, frame] = [sp >= one.stack && sp < one.end, framed(word('g_exc_frames', on))];
      found = frame && !(above && sp > frame.from) ? frame : above ? { from: sp, registers: live[on] } : null;
    }
    return found && inside(found.from, one.end) && inside(one.task, one.task + one.size) ? [{ ...one, ...found }] : [];
  });
  const main = tasks?.find((one) => one.task === task);
  const all = [{ ...main, ...crashed, task }, ...good];
  const parts = all.flatMap((one) => [[one.task, one.task + one.size], [one.from, one === all[0] && interrupts ? 0 : one.end]])
    .filter(([from, to]) => inside(from, to)).map(([from, to]) => ({ address: from, size: to - from }));
  return { left: tasks && total > known.length ? total - all.length : null, core: makeCore({ chip, ram, address, tasks: all, parts, interrupts, revision, hash: /^[0-9a-f]+$/.test(own) ? own : '', details: text(word('g_panic_abort_details'), 1000), trace: trace?.note ? trace : null }) };
}

// Only the RAM as a core dump, so that GDB can look into it. Its one task is made up, unless it is given.
const ramCore = ({ chip, ram, address }, { task = address, registers = Buffer.alloc(128), revision = null, hash = '' } = {}) => makeCore({ chip, ram, address, tasks: [{ task, registers }], parts: [], interrupts: 0, revision, hash, details: '', trace: null });

// What the CPU reported, for a crash that ESP-IDF did not save. The names are those of the RISC-V specification.
const causes = ['Instruction address misaligned', 'Instruction access fault', 'Illegal instruction', 'Breakpoint', 'Load address misaligned', 'Load access fault', 'Store address misaligned', 'Store access fault'];
function causeOf({ cause, value }) {
  const number = cause & 0xfff; // The other bits of the CLIC say what the CPU did before.
  if (cause >>> 31) return `Interrupt ${number}`;
  return `${causes[number] ?? `Exception ${number}`}${[0, 1, 4, 5, 6, 7].includes(number) ? ` at 0x${value.toString(16).padStart(8, '0')}` : ''}`;
}

const folders = (...parts) => {
  try {
    const place = path.join(...parts);
    return fs.readdirSync(place).map((name) => path.join(place, name));
  } catch {
    return [];
  }
};
const newer = (one, other) => one.localeCompare(other, 'en', { numeric: true });

// The files with the names of the code in the ROM of a chip, one for each of its revisions.
function romsOf(chip) {
  const root = process.env.IDF_TOOLS_PATH ?? path.join(os.homedir(), '.espressif');
  const places = [root, path.join(root, 'tools')].flatMap((one) => folders(one, 'esp-rom-elfs').concat(folders(one, 'tools', 'esp-rom-elfs')));
  const newest = places.sort((one, other) => newer(path.basename(one), path.basename(other))).at(-1);
  return newest ? folders(newest).filter((one) => new RegExp(`^${chip}_rev\\d+_rom\\.elf$`).test(path.basename(one))) : [];
}

// The Python of the ESP-IDF that has the newest esp-coredump, and the place of its gdb.
// ESP_DEBUG_LAB_PYTHON can name another Python.
function tools() {
  const root = process.env.IDF_TOOLS_PATH ?? path.join(os.homedir(), '.espressif');
  const gdb = [root, path.join(root, 'tools')].flatMap((one) => folders(one, 'tools', 'riscv32-esp-elf-gdb').concat(folders(one, 'riscv32-esp-elf-gdb')))
    .sort((one, other) => newer(path.basename(one), path.basename(other))).at(-1);
  const env = { ...process.env, PATH: [gdb && path.join(gdb, 'riscv32-esp-elf-gdb', 'bin'), process.env.PATH].filter(Boolean).join(path.delimiter) };
  if (process.env.ESP_DEBUG_LAB_PYTHON) return { python: process.env.ESP_DEBUG_LAB_PYTHON, version: null, env };
  const homes = [...folders(root, 'python_env'), ...folders(root, 'tools', 'python').map((one) => path.join(one, 'venv'))];
  const found = homes.flatMap((home) => folders(home, 'lib').flatMap((one) => folders(one, 'site-packages'))
    .map((one) => ({ python: path.join(home, 'bin', 'python'), version: /^esp_coredump-([\d.]+)\.dist-info$/.exec(path.basename(one))?.[1] })))
    .filter((one) => one.version && fs.existsSync(one.python)).sort((one, other) => newer(one.version, other.version)).at(-1);
  if (!found) throw refuse('ESP Debug Lab explains a crash with the tools of ESP-IDF, and found none. Install ESP-IDF, or name its Python in ESP_DEBUG_LAB_PYTHON.');
  return { ...found, env };
}

const longest = 60000;
const most = 2e7; // More text than this is too much for the page.
function run({ python, env }, options, { input = '', task = 'explain the crash', name = 'Python' } = {}) {
  return new Promise((resolve, reject) => {
    const program = spawn(python, options, { env, timeout: longest });
    let output = '';
    let errors = '';
    program.stdout.setEncoding('utf8').on('data', (part) => { output += part; if (output.length > most) program.kill(); });
    program.stderr.setEncoding('utf8').on('data', (part) => { errors = (errors + part).slice(-10000); });
    program.stdin.on('error', () => {});
    program.stdin.end(input);
    program.on('error', () => reject(refuse(`The ${name} of ESP-IDF could not be started.`)));
    program.on('close', (code, signal) => {
      if (code === 0) return resolve(output);
      if (output.length > most) return reject(refuse('The tool of ESP-IDF answered with more than the page can show.'));
      const last = (errors.trim() || output.trim()).split('\n').at(-1)?.replace(/^(ERROR|A fatal error occurred): /, '');
      return reject(refuse(signal ? 'The tool of ESP-IDF did not answer in time.' : `The tool of ESP-IDF could not ${task}. ${last ?? ''}`.trim()));
    });
  });
}

// What esp-coredump says about a core dump, which is an ELF file as `core`, or as `dump` the text from a
// serial port or, if `kind` says raw, the content of the flash. `info`
// has the registers and the tasks, from the same core dump. `core` is that dump as an ELF file, which
// the tool makes from the others, in base64. `trace` is 'used' if the answer comes from a hardware trace
// too, one that ends in this crash.
async function readDump({ folder, elf, chip, core, dump, kind = core ? 'elf' : 'b64' }) {
  const found = tools();
  if (found.version && newer(found.version, '1.18') < 0) throw refuse(`This needs esp-coredump 1.18 or newer, and the newest here is ${found.version}. Update it in the Python environment of ESP-IDF.`);
  const file = path.join(folder, `${randomUUID()}.core`);
  fs.writeFileSync(file, core ?? dump, { mode: 0o600 });
  const ask = async (what, ...more) => (await run(found, ['-m', 'esp_coredump', '--chip', chip, what, ...more, '-t', kind, '-c', file, elf])).replace(/^espcoredump\.py .*\n/, '').trim();
  const report = `${file}.json`;
  const made = `${file}.elf`;
  try {
    // Without the second answer the first is still worth showing.
    const [text, info] = await Promise.allSettled([ask('analyze', '--json', report, ...(core ? [] : ['-s', made])), ask('info_corefile')]);
    if (text.status === 'rejected') throw text.reason;
    const whole = core ?? fs.readFileSync(made);
    return { tool: `esp-coredump${found.version ? ` ${found.version}` : ''}`, text: text.value, info: info.value ?? '', core: whole.toString('base64'), ...readReport(report, whole) };
  } finally {
    for (const one of [file, report, made]) fs.rmSync(one, { force: true });
  }
}

// The tasks of the app, the layout of its heaps and the revision of the chip, for a core dump that has
// only the RAM so far. Without them the crashed task is still explained, so a tool that fails is no
// reason to stop.
async function readTasks({ folder, elf, chip, core, fuses = { address: 0, words: [] } }) {
  return ask({ folder, core }, (file) => ['tasks.py', elf, file, chip, String(fuses.address), ...fuses.words.map(String)]);
}

// What the blocks of a heap hold, by the types in the ELF file. `given` says where they are and who
// points to them. A block without a type is not in the answer.
async function readBlocks({ folder, elf, core, given }) {
  return ask({ folder, core, more: JSON.stringify(given) }, (file, more) => ['blocks.py', elf, file, more]);
}

// Runs a script of this folder with a core dump, and gives nothing if it fails.
async function ask({ folder, core, more = '' }, options) {
  const file = path.join(folder, `${randomUUID()}.core`);
  const second = `${file}.json`;
  try {
    fs.writeFileSync(file, core, { mode: 0o600 });
    fs.writeFileSync(second, more, { mode: 0o600 });
    const [script, ...given] = options(file, second);
    return JSON.parse(await run(tools(), [path.join(__dirname, script), ...given]));
  } catch {
    return {};
  } finally {
    for (const one of [file, second]) fs.rmSync(one, { force: true });
  }
}

// What the hardware trace shows of a crash, as places in the code. `origin` has the instructions that gave
// the bad value, `stack` the callers, and `last` the last calls and returns, the newest first. The callers
// end where the trace is not sure of them, and those in the ROM can be missing. Of a loop the trace has the last pass.
function trailOf({ origin = [], stack = [], history = [] }) {
  const place = (site, more) => ({ ...frameOf(site), ...more });
  const isPlace = ({ site }) => /^0x[0-9a-f]+$/.test(site?.pc);
  const nameOf = (one) => (one?.function ? `${one.function}()` : one?.pc);
  const value = (one) => (one.value ? `the value ${one.value}` : 'its value');
  // Something ran in between, and the trace cannot prove that the value survived it.
  const did = (one, word) => `This instruction ${one.crossed?.length ? 'probably ' : ''}${word}`;
  const end = stack.findIndex((one) => one.unsure);
  const steps = (all) => all.flatMap((one) => (one.kind === 'loop' ? steps(one.body ?? []) : [one]));
  return {
    origin: origin.filter((one) => !['unknown', 'pointer'].includes(one.kind)).flatMap((one) => [
      { site: one.site, note: `${did(one, 'gave')} ${one.register} ${value(one)}${one.address ? `, read from ${one.symbol ? `${one.symbol} at ` : ''}${one.address}` : ''}.` },
      { site: one.store, note: `${did(one, 'wrote')} ${value(one)} to ${one.address}, where it was read later.` },
    ]).filter(isPlace).map(({ site, note }) => place(site, { note })),
    stack: stack.slice(0, end < 0 ? stack.length : end).filter(isPlace).map(({ site }) => place(site)),
    last: steps(history).filter((one) => isPlace(one) && one.dest && ['call', 'return'].includes(one.kind)).slice(-12).reverse()
      .map(({ kind, site, dest, detail }) => place(site, { label: `${nameOf(site)} ${kind === 'call' ? 'called' : 'returned to'} ${nameOf(dest)}`, ...(detail && { note: `The ${detail}.` }) })),
  };
}

const frameOf = ({ pc, function: name, file, line }) => ({ pc: Number(pc), name: name ?? null, file: file ?? null, line: line ?? null });

// Whether the report used the hardware trace, all calls of the crashed task, the innermost first, and the
// registers and the calls of each task.
function readReport(file, core) {
  try {
    // ESP-IDF saves made up registers for a task whose stack is damaged.
    const saved = savedRegisters(core);
    const { trace, tasks } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const frames = tasks?.find((one) => one.crashed)?.frames ?? [];
    const traced = trace?.status === 'decoded' ? trace.cores.find((one) => one.crashed && one.anchor === 'match') : null;
    return {
      trace: traced ? 'used' : null,
      calls: frames.map((one) => `${one.function ?? one.pc}()${one.file ? ` at ${one.file}:${one.line}` : ''}`),
      tasks: (tasks ?? []).map((one) => ({
        name: String(one.name), task: Number(one.tcb) || null, crashed: Boolean(one.crashed),
        registers: one.crashed ? Object.entries(one.registers ?? {}).flatMap(([name, value]) => (/^0x[0-9a-f]+$/.test(value) ? [{ name, value: Number(value) }] : [])) : one.stack?.status === 'damaged' ? [] : saved.get(Number(one.tcb)) ?? [],
        frames: (one.frames ?? []).filter(({ pc }) => /^0x[0-9a-f]+$/.test(pc)).map(frameOf),
        ...(one.crashed && traced && { trail: trailOf(traced) }),
      })),
    };
  } catch {
    return { trace: null, calls: [], tasks: [] };
  }
}

// The decoder takes only some chip names, but works the same for each RISC-V chip.
const decoder = `import sys
from esp_idf_panic_decoder import PanicOutputDecoder
sys.stdout.buffer.write(PanicOutputDecoder('riscv32-esp-elf-', sys.argv[1], 'esp32c3').process_panic_output(sys.stdin.buffer.read()))`;

// The calls before a crash of which only the registers and the stack were printed.
async function readPanic({ elf, panic, reason }) {
  const calls = (await run(tools(), ['-c', decoder, elf], { input: panic })).trim();
  if (!/^#0 /m.test(calls)) throw refuse('The registers and the stack of the crash are not complete, so its calls cannot be found.');
  return { tool: 'esp-idf-panic-decoder', text: typeof reason === 'string' && reason ? `Crash: ${reason.slice(0, 500)}\n${calls}` : calls, info: panic.trim() };
}

module.exports = { causeOf, chipOf, coreOf, ramIn, readBlocks, readDump, readPanic, ramCore, readTasks, romsOf, run, tools, traceOf };
