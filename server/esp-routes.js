// What the ESP debug page can ask the server. There is one session at a time, since a chip
// can have one debugger only.
'use strict';
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Esp, find, installed } = require('./esp.js');
const EspMap = require('../web/esp-map.js');
const CacheCounters = require('../web/cache-counters.js');
const { CacheMonitor } = require('./cache.js');
const VariableView = require('../web/variable-view.js');
const { VariableMonitor, choose, valueOf, variableOf, withNames } = require('./variables.js');
const { causeOf, chipOf, coreOf, ramCore, ramIn, readBlocks, readDump, readPanic, readTasks, traceOf } = require('./crash.js');
const { allocatorWords, damageOf, earlier, findOwners, freedTwice, linked, readHeaps, savedHeap, savedPlaces, spoils } = require('./heap.js');
const { circlesOf, readWaits } = require('./waits.js');
const { readWatchdog } = require('./watchdog.js');
const { readObjects } = require('./objects.js');
const { damagedTasks, lostReturn, stacksOf, taskPlaces } = require('./tcb.js');
const { follow, leave, watch, words } = require('./writer.js');
const { readRom } = require('./rom.js');
const { countCalls, entered, rank, takeSuspects } = require('./hotspots.js');
const { readFunctions, readProfile, readTrace } = require('./trace.js');
const { addressOf, codeInRam, placeOf, readCalls, readFunction, readStores, readSymbols } = require('./program.js');

const idle = 15 * 60 * 1000;
const atOnce = 4;
const general = ['ra', 'sp', 'gp', 'tp', 't0', 't1', 't2', 'fp', 's1', ...Array.from({ length: 8 }, (_, index) => `a${index}`),
  ...Array.from({ length: 10 }, (_, index) => `s${index + 2}`), 't3', 't4', 't5', 't6'];
const mostWrites = 1000; // Each write halts the app for a moment, so a search for all of them ends here.
const allocator = /^(tlsf|multi_heap)_/;
const { freedTwice: freedAgain } = require('../web/crash.js');
const shown = ['pc', ...general, 'mstatus', 'mtvec', 'mepc', 'mcause', 'mtval'];

const refuse = (message, status = 400) => Object.assign(new Error(message), { status });
const checkElf = (bytes) => {
  if (bytes.length < 20 || bytes.readUInt32BE(0) !== 0x7f454c46) throw refuse('This is no ELF file. Choose the ELF file of the application, not the .bin.');
};

function createEsp(place) {
  let boards = new Map(); // The chips of the last search, each under a name that no other search gives.
  let session = null;
  let saved = null; // The heap damage in the core dump file that was opened last, for a search on a board.

  // Searching, connecting and ending wait for each other, so that two pages cannot start two
  // debuggers or end one that the other has just started.
  let turn = Promise.resolve();
  const alone = (work) => {
    const result = turn.then(work);
    turn = result.catch(() => {});
    return result;
  };

  async function end() {
    const old = session;
    session = null;
    if (!old) return null;
    clearTimeout(old.timer);
    return old.end();
  }

  function stayAwake() {
    clearTimeout(session.timer);
    const mine = session;
    mine.timer = setTimeout(() => alone(() => (session === mine ? end() : null)), idle);
    mine.timer.unref();
  }

  function current(id) {
    if (!session || session.id !== id) throw refuse('This session has ended. Start it again.', 410);
    if (session.problem) {
      // OpenOCD may still run after the cable was pulled, so it is ended here.
      const lost = session;
      alone(() => (session === lost ? end() : null));
      // The last lines often say what went wrong.
      throw Object.assign(refuse(lost.cache?.own ? `${lost.problem} ${CacheMonitor.unsure}` : lost.problem, 410), { log: lost.takeLog() });
    }
    return session;
  }

  // Whether the ELF file is that of the app on the chip. Once it is, it stays so until a command
  // can have changed the app. Another answer is asked for again, since the app may not have been
  // loaded when the chip was halted. Another instruction at the pc is proof enough.
  async function compare(found, same) {
    if (same === false) found.other = true;
    if (found.other) return false;
    const sure = found.fits === true || (found.fits === 'code' && !found.hash);
    if (!sure) found.fits = found.code || found.hash ? await found.compare(found) : null;
    return found.fits;
  }
  // These leave the app as it is. After any other command it is compared again.
  const harmless = /^\s*(halt|step|resume|reg|r?bp|r?wp|read_memory|md[bhw]|debug_level|targets|esp riscv_trace)\b[^;[]*$/;

  // Where ESP-IDF keeps the start of the hash of the ELF file, and that hash.
  function hashOf(sha, symbols, target) {
    const symbol = symbols.find((one) => one.name === 'app_elf_sha256_str');
    if (!symbol || symbol.size < 9 || symbol.size > 65 || EspMap.at(target, symbol.address, symbol.size) !== 'RAM') return null;
    return { address: symbol.address, size: symbol.size, text: sha };
  }

  // The function around the pc, if an ELF file was given. The file may belong to another
  // build, so its bytes are compared with those that the chip has there.
  async function where({ elf, symbols }, pc, code) {
    if (!elf || pc === null) return null;
    const found = await readFunction(elf, symbols, pc);
    if (!found) return { missing: true };
    const { word } = found.code.find((one) => one.address === pc);
    const real = code && (word.length === 4 ? code[0] : code[0] + code[1] * 65536);
    return { ...found, same: code ? parseInt(word, 16) === real : null };
  }

  // The session, if its ELF file can name what a trace holds.
  async function traceable(id) {
    const found = current(id);
    if (!found.elf) throw refuse('Add the ELF file of the app first. A trace holds no names, and cannot be read without it.');
    if (await compare(found) === false) throw refuse('This ELF file is not from the app on the chip, so its trace cannot be read. Choose the ELF file of the build that is flashed.');
    stayAwake();
    return found;
  }

  // The session, if its functions can be searched for cache misses.
  function searchable(found) {
    if (!CacheCounters.of(found.target)?.searched) throw refuse('Functions can be searched for cache misses on the ESP32-C5 only.');
    if (found.cache?.on) throw refuse('Stop the Cache Monitor first, since both use the same counters.');
    return found;
  }

  // Reads the traces while more samples are taken, but only a few at a time.
  function readLater(found, file) {
    const { elf, suspects } = found;
    return Promise.resolve(suspects.at(-atOnce)?.functions).then(() => readFunctions(file, elf)).catch((error) => ({ error })).finally(() => fs.rmSync(file, { force: true }));
  }


  // Work that halts the chip or takes much of the connection, so it cannot go on beside the variables.
  async function apart(found, work) {
    if (found.variables?.on) throw refuse('Stop Live variables first.');
    found.apart = (found.apart ?? 0) + 1;
    try {
      return await work();
    } finally {
      found.apart -= 1;
    }
  }

  // One search at a time has a watchpoint, and its calls come one after the other. A problem ends it, so
  // that no watchpoint stays behind which nobody looks at.
  function search(id, start, work) {
    const found = current(id);
    const result = (found.queue ?? Promise.resolve()).then(async () => {
      current(id);
      if (start && found.search) throw refuse('A search runs already. Stop it first.');
      try {
        return await work(found);
      } catch (error) {
        await disarm(found, true).catch(() => {});
        throw error;
      }
    });
    found.queue = result.catch(() => {});
    return result;
  }
  async function arm(found, elf, at, options) {
    if (found.elf !== elf) throw refuse('The ELF file has changed in the meantime. Try again.');
    await apart(found, () => watch(found, at, options));
    found.search = { at };
  }
  async function disarm(found, go) {
    const { search: old } = found;
    found.search = null;
    if (old) await apart(found, () => leave(found, old.at, go));
  }

  // Says who has each block of the heaps and what it holds. The answer is whether any type was read.
  async function decode({ folder, elf, symbols }, memory, core, heaps, tasks) {
    const variables = findOwners(memory, heaps, symbols, tasks, memory.sps);
    const used = heaps.flatMap((one) => one.blocks).filter((one) => !one.free);
    const blocks = used.map(({ address, size, guard }) => (guard ? [address, 8, Math.min(guard.asked, size - 12)] : [address, 0, size]));
    const kinds = await readBlocks({ folder, elf, core, given: { blocks, tasks, variables } });
    for (const one of used) one.decoded = kinds[one.address];
    return Object.keys(kinds).length > 0;
  }

  // Whether the RAM is that of an app that runs. After a reset it still has what was there before it, but
  // then the stack is not one of the app.
  function inApp({ symbols }, { sps }, { tasks = [] }) {
    const interrupts = symbols.find((one) => one.name === 'xIsrStack');
    const own = [...tasks.map(({ stack, end }) => [stack, end]), ...(interrupts ? [[interrupts.address, interrupts.address + interrupts.size]] : [])];
    return sps.some((sp) => own.some(([from, to]) => sp >= from && sp <= to));
  }

  // What the RAM of a halted app says about its heaps, or null if they are not there yet.
  function heapsOf(found, memory, more, started = false) {
    const list = found.symbols.find((one) => one.name === 'registered_heaps');
    return list && more.heap && (started || inApp(found, memory, more)) ? readHeaps(memory, list.address, more.heap) : null;
  }

  // The queues, mutexes and the like of a halted app.
  function objectsOf(found, memory, more, report) {
    const free = (heapsOf(found, memory, more) ?? []).flatMap((one) => one.blocks).filter((one) => one.free);
    return readObjects(more.tasks ?? [], [{ address: memory.address, bytes: memory.ram }], found.symbols, more.objects, report, free);
  }

  // The tasks of an app that was halted without a crash, and which of them wait for each other.
  async function hung(found, memory, more) {
    const { folder, elf, target: chip, symbols, hash } = found;
    const { core, left } = coreOf(memory, symbols, hash, null, more);
    const { tool, tasks, functions } = await explain({ folder, elf, chip, core }, symbols);
    const pieces = [{ address: memory.address, bytes: memory.ram }];
    const [waits, stacks] = [readWaits(more.tasks, pieces, symbols, { tasks, functions }), stacksOf(more.tasks, pieces)];
    const objects = objectsOf(found, memory, more, { tasks, functions });
    return { from: 'halt', tool, tasks: tasks.map((one) => ({ ...one, crashed: false })), functions, left, ...(waits.length && { waits }), ...(stacks.length && { stacks }), ...(objects.length && { objects }) };
  }

  // What the tool says about a core dump, with the code of all calls in it.
  async function explain(dump, symbols) {
    const { calls, ...report } = await readDump(dump);
    return { ...report, functions: await readCalls(dump.elf, symbols, report.tasks) };
  }

  function parsePanic(bytes) {
    try {
      const { panic, printed = '', reason = '' } = JSON.parse(bytes.toString());
      if ([panic, printed, reason].every((one) => typeof one === 'string') && panic) return { panic, printed, reason };
    } catch {}
    throw refuse('The request is not valid.');
  }

  // The same for a core dump that ESP-IDF made, with what it says about the heaps. The code that sets
  // the variable to look at first goes to the calls of the crashed task.
  async function explainSaved(dump, symbols) {
    const { calls, ...report } = await readDump(dump);
    const core = Buffer.from(report.core, 'base64');
    const more = await readTasks({ ...dump, core });
    const { tasks = [], heap: layout, objects: fields } = more;
    const pieces = ramIn(core);
    const crashed = report.tasks.find((one) => one.crashed);
    const heap = savedHeap(pieces, symbols, tasks, layout, {
      words: crashed && allocatorWords(crashed, pieces, symbols, report.text, (pc) => EspMap.at(dump.chip, pc) === 'ROM'), twice: freedAgain.test(report.text),
    });
    const spoiled = damagedTasks(tasks, pieces, symbols, new Set(report.tasks.map((one) => one.task)));
    const block = !['freed', 'twice'].includes(heap?.broken) && heap?.before.find((one) => one.used);
    const near = spoiled.find((one) => one.before)?.before;
    const suspect = block ? block.global && { name: block.owner, address: block.variable, why: 'which points to the block that may have been written past its end' }
      : near && { ...near, why: `which ${near.inside ? 'has' : 'lies just before'} the damaged TCB` };
    if (suspect && crashed) {
      const stores = (await readStores(dump.elf, suspect.address).catch(() => [])).slice(0, 6);
      if (stores.length) crashed.trail = { origin: [], stack: [], last: [], ...crashed.trail, heap: stores.map((one) => ({ ...one, note: `This code sets or uses ${suspect.name}, ${suspect.why}.` })) };
    }
    const functions = await readCalls(dump.elf, symbols, report.tasks);
    const smashed = crashed && lostReturn(crashed, pieces);
    const stacks = stacksOf(tasks, pieces);
    const waits = readWaits(tasks, pieces, symbols, { ...report, functions });
    const objects = readObjects(tasks, pieces, symbols, fields, { ...report, functions });
    const watchdog = readWatchdog(more, { ...report, functions });
    return { ...report, ...(heap && { heap }), ...(watchdog && { watchdog }), functions, ...(waits.length && { waits }), ...(spoiled.length && { spoiled }), ...(smashed && { smashed }), ...(stacks.length && { stacks }), ...(objects.length && { objects }) };
  }

  // Where the search for who did it can watch, as a core dump shows it.
  const placesIn = ({ heap, spoiled = [], smashed }) => ({ heap: heap ? savedPlaces(heap) : [], task: taskPlaces(spoiled), return: returnPlaces(smashed) });
  const returnPlaces = (smashed) => (smashed ? [{ kind: 'return', ...smashed }] : []);

  // The damage of the heap, or null. The places for the search are kept. `twice` is the stack pointer of a crash that says that a block was
  // freed twice. A crash is explained without the damage too.
  async function damaged(found, memory, core, more, twice) {
    const heaps = heapsOf(found, memory, more);
    if (!heaps) return null;
    if (damageOf(memory, heaps)) await decode(found, memory, core, heaps, more.tasks);
    const damage = damageOf(memory, heaps) ?? (twice ? freedTwice(memory, heaps, twice) : null);
    if (damage) found.places.heap = [damage, ...earlier(damage, heaps)];
    return damage;
  }

  const romOf = async (found) => { found.rom ??= await readRom(found, (at, count) => apart(found, () => words(found, at, count))); };
  const nameAt = (list, pc) => list.findLast((one) => one.address <= pc && pc < one.address + one.size)?.name ?? null;

  // Whether code belongs to the allocator of ESP-IDF, which is in the ROM of most chips.
  const allocates = ({ symbols, rom }, pc) => allocator.test(nameAt(symbols, pc) ?? nameAt(rom.list, pc));

  // The code that a core was in, from its registers and the RAM.
  async function callsAt({ elf, folder, symbols, sha, rom, target: chip }, { registers, core }, memory, { tasks = [], revision = null }) {
    // A variable of FreeRTOS that has a word for each core.
    const own = (name) => {
      const symbol = symbols.find((one) => one.name === name);
      const place = symbol ? symbol.address + 4 * (core ?? 0) - memory.address : -1;
      return place >= 0 && place + 4 <= memory.ram.length ? memory.ram.readUInt32LE(place) : undefined;
    };
    const task = own('pxCurrentTCBs');
    // The revision of the chip leads to the names of its ROM, where the last write often comes from. No
    // file has those of a newer chip, so the calls begin with the one that called the ROM. Beside a file
    // of the ROM, GDB finds no function of an ESP32-P4 app without debug information, such as sprintf().
    const [pc, ra] = [registers.readUInt32LE(0), registers.readUInt32LE(4)];
    const inRom = EspMap.at(chip, pc) === 'ROM';
    const unknown = !rom.exact && inRom;
    const from = Buffer.from(registers);
    if (unknown) from.writeUInt32LE(ra - 2, 0);
    // The allocator calls more functions in the ROM. The first return address into the app ends the frames of the
    // ROM, and a function keeps it in the last word of its frame.
    let outside = !unknown || EspMap.at(chip, ra) !== 'ROM';
    const top = registers.readUInt32LE(8) - memory.address;
    const functions = outside ? [] : symbols.filter((one) => !one.object);
    for (let at = top + 12; !outside && top >= 0 && at < Math.min(top + 512, memory.ram.length - 3); at += 16) {
      const back = memory.ram.readUInt32LE(at);
      if (EspMap.at(chip, back) === 'ROM' || !nameAt(functions, back - 2)) continue;
      from.writeUInt32LE(back - 2, 0);
      from.writeUInt32LE(at + 4 + memory.address, 8);
      outside = true;
    }
    const above = outside ? (await readDump({ folder, elf, chip, core: ramCore(memory, { task, registers: from, revision: inRom ? revision : null, hash: sha.slice(0, 64) }) })).calls : [];
    const calls = unknown ? [`${nameAt(rom.list, pc) ?? 'code in the ROM'}()`, ...above] : above;
    // An interrupt runs while a task is the current one, but it is not the code of this task.
    const interrupt = Boolean(own('port_uxInterruptNesting'));
    return { calls, core, interrupt, task: interrupt ? null : tasks.find((one) => one.task === task)?.name ?? null };
  }

  // The lines around the innermost of these calls that has a source file here, or null. The functions
  // of ESP-IDF that lead to the allocator say nothing.
  async function sourceOf({ elf, symbols }, calls) {
    const [, name, file, line] = calls.map((one) => /^(\S+)\(\) at (?!components\/(?:heap|esp_libc|freertos)\/)(.+):(\d+)$/.exec(one)).find(Boolean) ?? [];
    const symbol = symbols.find((one) => one.name === name);
    const code = symbol && await readFunction(elf, symbols, symbol.address);
    const text = code?.sources.find((one) => one.file.endsWith(file))?.text;
    if (!text) return null;
    const from = Math.max(0, line - 3);
    return { file, line: Number(line), from: from + 1, lines: text.split('\n').slice(from, from + 5) };
  }

  // The function and the line of an instruction, and its text if the source file is here.
  async function codeAt({ elf, symbols, rom, target }, pc) {
    const code = await readFunction(elf, symbols, pc).catch(() => null);
    const { file, line } = code?.code.find((one) => one.address === pc) ?? {};
    const text = code?.sources.find((one) => one.file === file)?.text?.split('\n')[line - 1]?.trim();
    return { name: code?.name ?? nameAt(rom.list, pc), start: code?.address ?? null, rom: EspMap.at(target, pc) === 'ROM', file: file ? path.basename(file) : null, line: line ?? null, text: text ?? null };
  }

  function dropSamples(found) {
    for (const file of found.samples ?? []) fs.rmSync(file, { force: true });
    found.samples = [];
  }

  const routes = {
    find: () => alone(async () => {
      place ??= await installed();
      // The script opens the adapter itself, which fails while a session holds it.
      const left = await end();
      boards = new Map(); // Also a search that fails makes the old list useless.
      const list = await find(place).catch((error) => { throw refuse([error.message, left].filter(Boolean).join(' ')); });
      boards = new Map(list.map((one) => [randomUUID(), one]));
      return { left, boards: [...boards].map(([id, { name, target, files }]) => ({ id, name, target, files })) };
    }),

    connect: ({ board }) => alone(async () => {
      const chosen = boards.get(board);
      if (!chosen) throw refuse('This list of chips is out of date. Find the chips again.');
      if (!/^esp32(c|h|p|s31)/.test(chosen.target)) throw refuse(`ESP Debug Lab shows chips with a RISC-V core. The ${chosen.target} has another one.`);
      const left = await end();
      const created = new Esp(place);
      created.id = randomUUID();
      session = created;
      stayAwake();
      try {
        return { id: created.id, left, ...await created.start(chosen) };
      } catch (error) {
        created.close();
        if (session === created) await end();
        throw Object.assign(refuse([error.message, left].filter(Boolean).join(' ')), { log: created.takeLog() });
      }
    }),

    async elf({ id, name, bytes }) {
      const found = current(id);
      const free = () => {
        if (found.trace !== null) throw refuse('Stop the hardware trace first. It is read with the ELF file that is there now.');
        if (found.search) throw refuse('Stop the search first. It uses the ELF file that is there now.');
      };
      free();
      checkElf(bytes);
      const elf = path.join(found.folder, `${randomUUID()}.elf`);
      fs.writeFileSync(elf, bytes);
      try {
        const symbols = await readSymbols(elf);
        if (symbols.length === 0) throw refuse('This file has no symbols. Choose the ELF file of the application, not the .bin.');
        const sha = createHash('sha256').update(bytes).digest('hex');
        free();
        Object.assign(found, {
          elf, symbols, rom: null, fits: null, other: false, sha, hash: hashOf(sha, symbols, found.target),
          code: codeInRam(bytes, (address, size) => EspMap.at(found.target, address, size) === 'RAM'),
        });
      } catch (error) {
        // The file before this one stays in use.
        fs.rmSync(elf, { force: true });
        throw error;
      }
      found.places = null;
      found.variables?.fail('Another ELF file was chosen.');
      const called = String(name ?? 'the file');
      const [fits, place] = await Promise.all([compare(found), placeOf(elf, called, bytes)]);
      return { name: called, fits, place };
    },

    async command({ id, command }) {
      const found = current(id);
      stayAwake();
      if (found.search) throw refuse('Stop the search first.');
      const answer = await found.operate({ command });
      if (!harmless.test(command)) Object.assign(found, { fits: null, other: false });
      return found.elf ? { ...answer, fits: found.other ? false : found.fits } : answer;
    },

    async inspect({ id }) {
      const found = current(id);
      const seen = await found.inspect(shown);
      if (seen.state.running) return { ...seen, where: null };
      const at = await where(found, seen.state.pc, seen.code);
      return { ...seen, where: at, fits: await compare(found, at?.same) };
    },

    // Where a breakpoint goes or where memory is read, from an address or a name of the program.
    async locate({ id, place: wanted, data }) {
      const found = current(id);
      const text = String(wanted ?? '').trim();
      const typed = /^0x[0-9a-f]{1,8}$/i.test(text) ? parseInt(text, 16) : null;
      const named = typed === null && found.symbols ? addressOf(found.symbols, text) : null;
      if (typed === null && named === null) throw refuse(found.symbols ? `The ELF file has nothing with the name ${text}. Type its exact name or an address such as 0x42000000.` : 'Type an address such as 0x42000000. Names need the ELF file of the application.');
      const address = typed ?? named;
      if (data) return { address };
      if (address % 2) throw refuse('An instruction never begins at an odd address.');
      stayAwake();
      return { address, size: await found.measure(address) };
    },

    // Why an app crashed whose core dump came as a file. It needs no chip and no session. The first `size`
    // bytes are the core dump, and the ELF file of the app follows. With `panic` they are what `Crash.panicOf`
    // found in a log.
    async dump({ size, name, bytes, panic = false }) {
      if (!Number.isInteger(size) || size < 64 || size >= bytes.length) throw refuse('The request is not valid.');
      const [core, app] = [bytes.subarray(0, size), bytes.subarray(size)];
      const said = panic ? parsePanic(core) : null;
      if (said) checkElf(app);
      if (said && app.readUInt16LE(18) !== 243) throw refuse('This app is not for a RISC-V chip. Xtensa chips such as the ESP32 and the ESP32-S3 are not supported yet.');
      if (said?.printed && !createHash('sha256').update(app).digest('hex').startsWith(said.printed)) throw refuse('The crash in this log is that of another build than this ELF file.');
      const chip = said ? null : chipOf(core);
      if (!said && !chip) throw refuse('This core dump does not name a RISC-V chip that ESP Debug Lab knows. Xtensa chips such as the ESP32 and the ESP32-S3 are not supported yet.');
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'esp-debug-lab-dump-'));
      try {
        const elf = path.join(folder, 'app.elf');
        fs.writeFileSync(elf, app);
        const symbols = await readSymbols(elf);
        if (symbols.length === 0) throw refuse('This file has no symbols. Choose the ELF file of the application, not the .bin.');
        if (said) {
          const [report, place] = await Promise.all([readPanic({ elf, ...said }), placeOf(elf, String(name ?? ''), app)]);
          return { from: 'panic', place, ...report };
        }
        const file = core.readUInt32BE(0) === 0x7f454c46 ? { core } : { dump: core, kind: 'raw' };
        const [report, place] = await Promise.all([explainSaved({ folder, elf, chip, ...file }, symbols), placeOf(elf, String(name ?? ''), app)]);
        saved = { search: randomUUID(), sha: createHash('sha256').update(app).digest('hex'), places: placesIn(report) };
        return { from: 'file', chip, place, ...report, search: saved.search };
      } finally {
        fs.rmSync(folder, { recursive: true, force: true });
      }
    },

    // Where the panic handler begins. A lockup never gets past its first instructions.
    async handler({ id }) {
      const found = current(id);
      if (!found.elf) throw refuse('Add the matching application ELF first. It says where the panic handler is.');
      if (await compare(found) === false) throw refuse('This ELF file is not from the app on the chip. Choose the ELF file of the build that is flashed.');
      const address = addressOf(found.symbols, '_panic_handler');
      if (address === null) throw refuse('This ELF file has no panic handler of ESP-IDF.');
      return { address };
    },

    // Why the app crashed. The core dump that the app printed is the best, and the page brings it.
    // Without one a chip that stands still in the crash is read, and last come the printed registers.
    // `old` says that nobody listens to the port now, so the dump can be that of an earlier crash.
    async crash({ id, dump, panic, printed, reason, old }) {
      const found = current(id);
      if (!found.elf) throw refuse('Choose the ELF file of the application first. It resolves the symbols and source lines.');
      stayAwake();
      const { elf, folder, symbols, hash, target: chip } = found;
      const app = typeof dump === 'string' && /^[A-Za-z0-9+/=\n]+$/.test(dump) ? async () => {
        const report = await explainSaved({ folder, elf, chip, dump }, symbols);
        found.places = placesIn(report);
        return { from: 'dump', ...report };
      } : null;
      if (app && !old) return app();
      // With the file of another build the crash would be looked for in the wrong place of the RAM.
      const other = await compare(found) === false;
      const halted = other ? null : await found.crash(symbols);
      found.places = { heap: [], task: [], return: [] };
      if (halted) {
        const trace = traceOf(halted, symbols);
        const more = await readTasks({ folder, elf, chip, core: coreOf(halted, symbols, hash).core, fuses: halted.fuses });
        const { core, left } = coreOf(halted, symbols, hash, trace, more);
        const memory = { ...halted, sps: halted.live.map((one) => one?.readUInt32LE(8) ?? null) };
        const report = await explain({ folder, elf, chip, core }, symbols);
        // Without a core dump the tool cannot name these two.
        const flag = addressOf(symbols, 'g_twdt_isr') - halted.address;
        if (halted.cause !== undefined) report.text = report.text.replace(/^Crash: not available$/m, `Crash: ${causeOf(halted)}`);
        else if (halted.ram[flag]) report.text = report.text.replace(/^Crash: .*$/m, 'Crash: Task watchdog got triggered').replace(/, bad address 0x[0-9a-f]+$/m, '');
        const twice = freedAgain.test(report.text) && halted.frame ? halted.ram.readUInt32LE(halted.frame - halted.address + 8) : null;
        const damage = await damaged(found, memory, core, more, twice);
        const pieces = [{ address: halted.address, bytes: halted.ram }];
        const stacks = stacksOf(more.tasks ?? [], pieces);
        // A broken list can lead to anything, so a task has to look like one.
        const known = (more.tasks ?? []).filter((one) => one.name && one.stack >= halted.address && one.stack < halted.address + halted.ram.length);
        const spoiled = damagedTasks(known, pieces, symbols, new Set(known.map((one) => one.task)));
        found.places.task = taskPlaces(spoiled);
        const crashed = report.tasks.find((one) => one.crashed);
        const smashed = crashed && lostReturn(crashed, pieces);
        found.places.return = returnPlaces(smashed);
        const waits = readWaits(more.tasks ?? [], pieces, symbols, report);
        const objects = objectsOf(found, memory, more, report);
        const watchdog = readWatchdog(more, report);
        return { from: 'chip', ...report, ...(watchdog && { watchdog }), ...(waits.length && { waits }), ...(stacks.length && { stacks }), ...(spoiled.length && { spoiled }), ...(smashed && { smashed }), ...(objects.length && { objects }), ...(damage && { damage }), left, trace: report.trace ?? (trace?.open ? 'open' : trace ? 'unused' : 'none') };
      }
      // Damage does no harm until the allocator comes there, so the app may not have crashed yet. It can also hang.
      let stands = null;
      if (!other && found.state?.running === false && symbols.some((one) => one.name === 'pxCurrentTCBs')) {
        const memory = await found.memory(addressOf(symbols, 'pxCurrentTCBs'));
        const core = ramCore(memory);
        const more = await readTasks({ folder, elf, chip, core, fuses: memory.fuses });
        const damage = await damaged(found, memory, core, more);
        if (damage) return { from: 'heap', damage };
        if (more.tasks && memory.live[memory.core] && inApp(found, memory, more)) {
          stands = () => hung(found, memory, more);
          if (circlesOf(more.tasks).length) return stands();
        }
      }
      if (app) return app();
      if ((typeof panic !== 'string' || !panic) && other) throw refuse('This ELF file is not from the app on the chip, so the crash cannot be found. Choose the ELF file of the build that is flashed.');
      if (typeof panic !== 'string' || !panic) {
        if (stands) return stands();
        throw refuse('The target is not halted in a crash, and the UART console has no core dump and no registers of one. If the app hangs or you think that the heap is damaged, halt the target and press again.');
      }
      // This tool does not look whether the file fits.
      if (typeof printed === 'string' && printed && !found.sha.startsWith(printed)) throw refuse('The crash in the UART console is that of another app than this ELF file.');
      return { from: 'panic', ...await readPanic({ elf, panic, reason }) };
    },

    // Lists the code that writes to a variable, and halts at a write of the value `until`. Each call is
    // one short piece, so that the page can stop between two.
    changes: ({ id, start, stop, name, reset, until }) => search(id, start, async (found) => {
      const { elf, folder, symbols, target: chip } = found;
      stayAwake();
      if (stop) {
        await disarm(found, true);
        return { state: found.state };
      }
      if (start) {
        if (!symbols) throw refuse('Add the ELF file of the app first, so that its variables can be found.');
        if (found.cache?.on) throw refuse('Stop the Cache Monitor first.');
        if (await compare(found) === false) throw refuse('This ELF file is not from the app on the chip. Choose the ELF file of the build that is flashed.');
        let place;
        try {
          place = variableOf(await withNames(elf, symbols, [String(name)]), name, chip);
        } catch (error) {
          throw refuse(error.message);
        }
        const wanted = until === undefined || until === null ? null : valueOf(until, place.size);
        if (Number.isNaN(wanted)) throw refuse(`${until} does not fit into ${name}, which has ${place.size === 1 ? '1 byte' : `${place.size} bytes`}.`);
        const entry = reset ? addressOf(symbols, 'call_start_cpu0') : null;
        await romOf(found);
        await arm(found, elf, place.address, { size: place.size, reset: Boolean(reset), entry });
        found.search.changes = { at: place.address, size: place.size, until: wanted, places: new Map(), rows: new Map(), writes: 0 };
      }
      const changes = found.search?.changes;
      if (!changes) throw refuse('The search has ended. Start it again.');
      const { at, size, rows, until: last } = changes;
      const reached = ({ was, now }) => last !== null && now === last && was !== now;
      const { writes, stopped, hit } = await apart(found, () => follow(found, at, ({ pc, registers, was, now }) => {
        const ra = registers?.readUInt32LE(4) ?? 0;
        const key = `${pc} ${ra}`;
        const row = rows.get(key) ?? { pc, ra, writes: 0 };
        rows.set(key, Object.assign(row, { writes: row.writes + 1, was, now, at: changes.writes++ }));
        return reached({ was, now }) || changes.writes >= mostWrites;
      }, size));
      const codeOf = async (pc) => {
        if (!changes.places.has(pc)) changes.places.set(pc, await codeAt(found, pc));
        return changes.places.get(pc);
      };
      for (const row of rows.values()) {
        if (row.by) continue;
        row.by = { ...await codeOf(row.pc) };
        // The code that called it is what counts for a function such as strcpy(). A call has 2 or 4 bytes.
        const caller = [await codeOf(row.ra - 2), await codeOf(row.ra - 4)].find((one) => one.line !== null);
        // After a call of its own, a function has a return address into itself.
        if (caller && caller.name !== row.by.name) row.by.caller = caller;
      }
      const answer = { writes, size, rows: [...rows.values()] };
      const full = Boolean(hit) && !reached(hit);
      if (hit && !full) {
        const memory = await found.memory(at);
        const by = await callsAt(found, hit, memory, await readTasks({ folder, elf, chip, core: ramCore(memory), fuses: memory.fuses }));
        answer.by = { ...by, was: hit.was, now: hit.now, source: await sourceOf(found, by.calls) };
      }
      if (hit || stopped) await disarm(found, full);
      return { ...answer, full, stopped, state: found.state };
    }),

    // The code that did the damage that was found last. The page asks until there is an answer. `start`
    // runs the app again from its start, and `stop` ends the search. `saved` names the core dump file whose
    // damage is wanted. `of` says what was damaged, the 'heap', a 'task' with its TCB, or a 'return' address.
    // In the heap a write is the damage if it was not made by the allocator and went into what belongs to the
    // allocator at that time.
    writer: ({ id, start, stop, saved: wanted, of, task }) => search(id, start, async (found) => {
      stayAwake();
      if (stop) {
        await disarm(found);
        return { state: found.state };
      }
      if (start && wanted) {
        if (saved?.search !== wanted) throw refuse('Another core dump was opened in the meantime. Open this one again.');
        if (saved.sha !== found.sha) throw refuse('This ELF file is not that of the core dump.');
        found.places = saved.places;
      }
      const { elf, folder, symbols, target: chip } = found;
      const hunt = start ? { places: ((['heap', 'task', 'return'].includes(of) && found.places?.[of]) || []).filter((one) => of !== 'task' || one.task === task), of, frees: [], more: null } : found.search?.hunt;
      if (!hunt) throw refuse('The search has ended. Start it again.');
      const [damage, ...others] = hunt.places;
      if (!damage) throw refuse('Analyze crash first. It says which memory was damaged.');
      const { at, kind, control, owner, least, highest, value: wrong } = damage;
      // FreeRTOS keeps the stack pointer of each task at such an address.
      const sound = (value) => (owner ? value === owner : value % 16 === 0 && value >= least && value <= highest);
      // The bootloader has other things at the place of a TCB or a stack.
      const begin = async () => {
        const [{ at: place, kind: what }] = hunt.places;
        await arm(found, elf, place, { entry: ['task', 'return'].includes(what) ? addressOf(symbols, 'call_start_cpu0') : null });
        found.search.hunt = hunt;
      };
      if (start) {
        const fits = await compare(found);
        if (fits === false) throw refuse('Another build is on the chip. Flash the one of this ELF file, then search again.');
        // The code alone can be the same in another build.
        if (!fits || (wanted && found.hash && fits !== true)) throw refuse('Nobody can say yet whether this ELF file is that of the app on the chip. Let the app run for a moment, then search again.');
        await romOf(found);
        await begin();
      }
      const twice = kind === 'twice';
      const last = twice || kind === 'return'; // Only the end of the app shows which write counts.
      const { writes, stopped, hit } = await apart(found, () => follow(found, at, async ({ pc, was, now }, word) => {
        if (was === now) return false;
        if (kind === 'task') return sound(was) && !sound(now) && !allocates(found, pc);
        if (kind === 'return') {
          if (now !== wrong) hunt.frees = [];
          return now === wrong;
        }
        if (kind === 'list') return allocates(found, pc) && !await linked(now, control, word);
        if (twice) return now & 1 && !(was & 1);
        // Links are only there while the block is free, and the size in front of them says that.
        return !allocates(found, pc) && (kind !== 'link' || Boolean(await word(damage.block.address - 4) & 1));
      }));
      const read = (memory) => readTasks({ folder, elf, chip, core: ramCore(memory), fuses: memory.fuses });
      // Goes on with another place, from the start of the app again. The page shows it if its block is known.
      const next = async (places, known = true) => {
        hunt.places = places;
        await begin();
        return { writes, state: found.state, ...(known && places[0].block && { damage: places[0] }) };
      };
      const finish = async (by) => {
        await disarm(found);
        return { writes, stopped, state: found.state, ...(by && { by: { ...by, source: await sourceOf(found, by.calls) } }) };
      };
      if (hit && kind === 'list') {
        // The block that malloc() took out of the list had the wrong link, so its link is searched next.
        await disarm(found);
        return next([{ kind: 'link', at: hit.was + 8, text: null, block: { address: hit.was + 8, size: null, free: true, owner: null, name: null } }]);
      }
      if (hit) {
        const memory = await found.memory(at);
        // Only the last ones before the crash count, so the others need no names.
        if (last) hunt.frees = [{ hit, memory }, ...hunt.frees].slice(0, 3);
        else if (kind === 'task') {
          const more = await read(memory);
          const by = inApp(found, memory, more) && await callsAt(found, hit, memory, more);
          // FreeRTOS clears a TCB before it makes a new task there.
          if (by && !by.calls.some((one) => /\/freertos\/.*\/tasks\.c:/.test(one))) return finish({ ...by, of: hunt.of, tcb: damage.task });
        } else {
          // Once the app runs, the layout of its heaps stays the same.
          const more = hunt.more ?? await read(memory);
          const before = { ...memory, ram: Buffer.from(memory.ram) };
          before.ram.writeUInt32LE(hit.was, at - memory.address);
          const heaps = heapsOf(found, before, more, Boolean(hunt.more));
          if (heaps) hunt.more = more;
          if (heaps && spoils(at, heaps, heapsOf(found, memory, more, true) ?? [])) {
            const by = await callsAt(found, hit, memory, await read(memory));
            // The allocator can use other functions, such as memset for the guards.
            if (!by.calls.some((one) => allocator.test(one))) return finish(by);
          }
        }
      }
      if (!stopped) return { writes, state: found.state };
      if (!last && others.length) {
        await disarm(found);
        return next(others, others[0].kind !== 'link'); // Such a one is only a guess from a core dump.
      }
      const [by, ...earlier] = await Promise.all((twice ? hunt.frees : hunt.frees.slice(0, 1)).map(async (one) => callsAt(found, one.hit, one.memory, await read(one.memory))));
      // The call behind the overwritten address is lost.
      if (by && !twice) by.calls = by.calls.filter((one) => !one.startsWith('0x'));
      return finish(by && { ...by, ...(twice ? { earlier } : { of: hunt.of }) });
    }),

    // The heaps of a halted app, with every block and who points to it.
    async heap({ id }) {
      const found = current(id);
      if (!found.elf) throw refuse('Add the ELF file of the app first. It says where the heaps are.');
      stayAwake();
      const { elf, folder, symbols, hash, target: chip } = found;
      const list = addressOf(symbols, 'registered_heaps');
      if (list === null) throw refuse('This ELF file has no heap of ESP-IDF.');
      const fits = await compare(found);
      if (fits === false) throw refuse('This ELF file is not from the app on the chip. Choose the ELF file of the build that is flashed.');
      const memory = await found.memory(list);
      // The app can have changed since it was compared, so the hash in the very RAM that was read counts.
      const [inRam] = hash && hash.address >= memory.address ? /^[0-9a-f]*/.exec(memory.ram.toString('latin1', hash.address - memory.address, hash.address - memory.address + hash.size)) : [''];
      if (hash ? inRam.length < 8 || !hash.text.startsWith(inRam) : !fits) throw refuse('Nobody can say yet whether this ELF file is that of the app on the chip. Resume the app for a moment, then halt it again.');
      const core = ramCore(memory);
      const { tasks, heap: layout } = await readTasks({ folder, elf, chip, core });
      if (!layout) throw refuse('The layout of the heap could not be read from the ELF file. This needs the tools of ESP-IDF and an ELF file with debug information.');
      // After a reset the RAM still has the heap from before it, while the chip runs in ROM. The app
      // calls functions in ROM too, but then the stack is one of its own.
      const heaps = memory.rom ? heapsOf(found, memory, { tasks, heap: layout }) : readHeaps(memory, list, layout);
      if (!heaps) throw refuse('The app has not made its heaps yet. Resume it, then halt it again.');
      const typed = await decode(found, memory, core, heaps, tasks);
      return { heaps, typed, damaged: Boolean(damageOf(memory, heaps)), address: memory.address, ram: memory.ram.toString('base64') };
    },

    // The calls of the app from the hardware trace of the chip. OpenOCD starts it, or the app does.
    async trace({ id, start, sure }) {
      // A trace that runs can always be stopped. Its ELF file was looked at when it started.
      const found = current(id).trace === null ? await traceable(id) : current(id);
      stayAwake();
      if (start) return apart(found, () => found.startTrace(sure === true));
      const { elf } = found;
      const { file, ...answer } = await found.stopTrace();
      if (!file) return answer;
      // The tools need some seconds, and the chip can go on with other commands.
      // The trace itself is kept also if they cannot read it.
      const raw = fs.readFileSync(file, 'base64');
      const trace = { ...await readTrace(file, elf).catch((error) => ({ problem: error.message })), raw };
      fs.rmSync(file, { force: true });
      return { ...answer, trace };
    },

    // One piece of a profile. The page asks for as many as it wants and then for the profile, so
    // it can stop at any time. Whatever was sampled before the `first` is dropped.
    async sample({ id, first, sure }) {
      const found = first ? await traceable(id) : current(id);
      stayAwake();
      if (first) dropSamples(found);
      const { file, state, crashed, problem } = await apart(found, () => found.sample(Boolean(first) && sure === true));
      if (file) found.samples.push(file);
      return { state, tracing: found.trace !== null, count: found.samples.length, more: file !== null && state.running, crashed, problem };
    },

    async profile({ id }) {
      const found = current(id);
      stayAwake();
      if (!found.samples?.length) throw refuse('There is no sample yet.');
      try {
        return { count: found.samples.length, ...await readProfile(found.samples, found.elf) };
      } finally {
        dropSamples(found);
      }
    },

    // One sample for the search of the functions with the cache misses. The page asks for each.
    async suspect({ id, first, sure }) {
      const found = searchable(first ? await traceable(id) : current(id));
      stayAwake();
      if (first) found.suspects = [];
      const { suspects } = found;
      const { file, state, crashed, problem, counted } = await apart(found, () => takeSuspects(found, Boolean(first) && sure === true));
      if (file && counted) suspects.push({ fills: counted.data.fills, accesses: counted.code.accesses, functions: readLater(found, file) });
      else if (file) fs.rmSync(file, { force: true });
      return { state, tracing: found.trace !== null, count: suspects.length, more: file !== null && state.running, crashed, problem };
    },

    // The functions that are worth a closer look, each with its address and place.
    async suspects({ id }) {
      const found = current(id);
      stayAwake();
      const taken = found.suspects ?? [];
      found.suspects = [];
      if (!taken.length) throw refuse('There is no sample yet.');
      const { elf, symbols } = found;
      const read = await Promise.all(taken.map(async (one) => ({ ...one, ...await one.functions })));
      const good = read.filter((one) => !one.error);
      if (!good.length) throw read[0].error;
      const list = [];
      for (const { name, share, score } of rank(good)) {
        if (list.length === 5) break;
        // Interrupts and functions that the compiler put into others have no address, and those with
        // a name that the app has twice cannot be told apart. Their callers are in the list too.
        const same = symbols.filter((one) => one.name === name);
        if (same.length === 1 && !entered.test(name)) list.push({ name, share, score, address: same[0].address });
      }
      return { count: good.length, fills: good.reduce((sum, one) => sum + one.fills, 0), list };
    },

    // What one call of a function costs in cache misses, by its name or address.
    async calls({ id, place: wanted }) {
      const found = searchable(current(id));
      const text = String(wanted ?? '').trim();
      if (!found.symbols) throw refuse('Add the ELF file of the app first, so that its functions can be found.');
      if (await compare(found) === false) throw refuse('This ELF file is not from the app on the chip. Choose the ELF file of the build that is flashed.');
      const address = /^0x[0-9a-f]{1,8}$/i.test(text) ? parseInt(text, 16) : addressOf(found.symbols, text);
      const symbol = found.symbols.find((one) => one.address === address);
      if (!symbol) throw refuse(`The ELF file has no function ${text}. The compiler may have put it into the function that calls it.`);
      if (entered.test(symbol.name)) throw refuse(`${symbol.name} is entered by an interrupt and not by a call, so its calls cannot be counted.`);
      const { refuse: never, ask } = EspMap.check(found.target, 'hw', address, 2);
      if (never || ask || address % 2 || !await readFunction(found.elf, found.symbols, address)) throw refuse(`${text} is no function.`);
      stayAwake();
      return { name: symbol.name, address, ...await apart(found, () => countCalls(found, address)) };
    },

    // The C code of a function, to look at while the app runs.
    async source({ id, address }) {
      const found = current(id);
      const where = found.elf && Number.isInteger(address) ? await readFunction(found.elf, found.symbols, address) : null;
      if (!where) throw refuse('The ELF file has no code there.');
      stayAwake();
      return { where };
    },

    // Starts to watch the cache counters of the running app, or stops it. Only the chip decides which
    // registers that are.
    async cache({ id, start, have }) {
      const found = current(id);
      stayAwake();
      if (!start) {
        if (found.cache?.on) await found.cache.stop();
        return { cache: found.cache?.report(have) ?? null };
      }
      const map = CacheCounters.of(found.target);
      if (!map) throw refuse('ESP Debug Lab knows the cache counters of the ESP32-C5 and the ESP32-P4 only.');
      if (found.cache?.on) throw refuse('The cache counters are watched already.');
      if (found.variables?.on) throw refuse('Stop Live variables first.');
      if (found.cache?.own && !await found.cache.stop()) throw refuse(CacheMonitor.unsure);
      const old = found.cache;
      found.cache = new CacheMonitor(found, (old?.run ?? 0) + 1);
      try {
        await found.cache.start();
      } catch (error) {
        // Its bits may still be on. If not, the last run is worth more than one that never began.
        if (!found.cache.own) found.cache = old;
        throw error;
      }
      return { cache: found.cache.report() };
    },

    // Starts to watch variables of the running app, or stops it. The page gives their names, and only
    // the ELF file says where they are.
    async variables({ id, start, names, haveVariables }) {
      const found = current(id);
      stayAwake();
      if (!start) {
        found.variables?.stop();
        return { variables: found.variables?.report(haveVariables) ?? null };
      }
      if (!VariableView.of(found.target)) throw refuse('ESP Debug Lab does not know the memory of this chip.');
      if (!found.symbols) throw refuse('Add the ELF file of the app first, so that its variables can be found.');
      if (await compare(found) === false) throw refuse('This ELF file is not from the app on the chip. Choose the ELF file of the build that is flashed.');
      if (!found.hash) throw refuse('This ELF file does not have the hash that ESP-IDF puts into an app, so nothing can show that it is the app on the chip.');
      const { elf } = found;
      let symbols;
      try {
        const asked = Array.isArray(names) ? names.slice(0, VariableView.most).filter((one) => typeof one === 'string') : [];
        symbols = choose(names, await withNames(elf, found.symbols, asked), found.target);
      } catch (error) {
        throw refuse(error.message);
      }
      if (found.elf !== elf) throw refuse('The ELF file has changed in the meantime. Try again.');
      if (found.variables?.on) throw refuse('Variables are watched already.');
      if (found.cache?.on) throw refuse('Stop the Cache Monitor first.');
      if (found.trace !== null) throw refuse('Stop the hardware trace first.');
      if (found.apart || found.search) throw refuse('Wait until the profile or the search is over.');
      const old = found.variables;
      const mine = found.variables = new VariableMonitor(found, symbols, (old?.run ?? 0) + 1);
      try {
        await mine.start();
      } catch (error) {
        // The last run is worth more than one that never began.
        if (found.variables === mine) found.variables = old;
        throw error;
      }
      return { variables: mine.report() };
    },

    // The page asks this again and again, so it does not count as use. A monitor that runs does.
    // `awaited` says that the app runs until the crash before a lockup.
    async state({ id, have, haveVariables, awaited }) {
      const found = current(id);
      let state = await found.current();
      let passed = false;
      const symbols = found.symbols ?? [];
      // Only an app for a chip with coprocessors has this function.
      if (awaited && !state.running && state.pc === addressOf(symbols, '_panic_handler') && symbols.some((one) => one.name === 'pxPortUpdateCoprocOwner')) {
        passed = await found.letPass(state.pc);
        ({ state } = found);
      }
      if (found.cache?.on || found.variables?.on) stayAwake();
      return { state, passed, points: found.points, ...(found.elf && { fits: found.other ? false : found.fits }), tracing: found.trace !== null, cache: found.cache?.report(have) ?? null, variables: found.variables?.report(haveVariables) ?? null, log: found.takeLog() };
    },

    close: ({ id }) => alone(async () => {
      return { left: session?.id === id ? await end() : null };
    }),
  };

  return {
    end,
    async answer(name, request) {
      return Object.hasOwn(routes, name) ? routes[name](request) : null;
    },
  };
}

module.exports = { createEsp };
