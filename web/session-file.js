// Writes a session into one zip file and reads it again. `manifest.json` names every file in it and
// says of which kind it is, so that more kinds can come later. A file can come from somebody else,
// so nothing in it is believed before it was checked.
'use strict';
const SessionFile = {};
{
  const { causes } = typeof EspTime === 'undefined' ? require('./esp-time.js') : EspTime;
  const { sources } = typeof Crash === 'undefined' ? require('./crash.js') : Crash;
  const { write, read } = typeof Zip === 'undefined' ? require('./zip.js') : Zip;
  const CacheParts = typeof CacheCounters === 'undefined' ? require('./cache-counters.js') : CacheCounters;
  const Variables = typeof VariableView === 'undefined' ? require('./variable-view.js') : VariableView;
  const name = 'ESP Debug Lab session';
  const version = 1;
  const most = 500e6; // More bytes than this is too much for the page.
  // What a recording is made of. Everything else is worked out again.
  const parts = ['command', 'kind', 'level', 'time', 'failed', 'output', 'entries', 'items', 'groups', 'speed', 'from', 'placed', 'messages', 'polls'];
  const pick = (one, keys) => Object.fromEntries(keys.filter((key) => one[key] !== undefined).map((key) => [key, one[key]]));
  const spoken = ['command', 'at', 'failed', 'output'];

  const traceParts = ['about', 'calls', 'code'];
  const crashParts = ['from', 'tool', 'text', 'info', 'trace', 'left', 'damage', 'by', 'heap', 'waits', 'spoiled', 'smashed', 'stacks', 'objects', 'signs', 'watchdog'];
  const codeParts = ['tasks', 'functions'];
  const profileParts = ['about', 'hot', 'problem'];
  const paths = { commands: 'commands.json', log: 'openocd.log', uart: 'uart.jsonl', crash: 'crash.json', code: 'crash-code.json', core: 'coredump.elf', raw: 'trace/001.esptrace', trace: 'trace/001.json', profile: 'trace/profile.json', flame: 'trace/profile.speedscope.json', cache: 'cache.json', spots: 'cache-hotspots.json', variables: 'variables.json', heap: 'heap.json', ram: 'heap-ram.bin', changes: 'changes.json' };
  const spotsParts = ['about', 'list'];
  const spotParts = ['name', 'address', 'share', 'score', 'why', 'calls', 'fills', 'reads', 'code'];
  const variablesParts = ['target', 'symbols', 'cut', 'samples'];
  const heapParts = ['address', 'typed', 'heaps'];
  const heapFields = ['name', 'start', 'size', 'free', 'low', 'unread', 'problem', 'doubt', 'blocks'];
  const blockFields = ['address', 'size', 'free', 'heap', 'guard', 'owner', 'top', 'decoded'];
  const onlyHeap = ({ heaps, ...one }) => ({ ...pick(one, heapParts), heaps: heaps.map((heap) => ({ ...pick(heap, heapFields), blocks: heap.blocks.map((block) => pick(block, blockFields)) })) });
  const changesParts = ['name', 'size', 'rows', 'by'];
  const cacheParts = ['target', 'own', 'units', 'caches', 'samples'];

  // `lines` are the commands of the command console. Each names its recording, or null if the
  // page has let that go.
  SessionFile.pack = ({ about, recordings, lines, log, uart, crash, trace, profile, cache, spots, variables, heap, changes }) => {
    const places = recordings.map(({ command }, index) => `traffic/${String(index + 1).padStart(3, '0')}-${command.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30)}.json`);
    const commands = lines.map((one) => ({ ...pick(one, spoken), traffic: places[recordings.indexOf(one.recording)] ?? null }));
    const files = [
      { kind: 'commands', path: paths.commands, content: JSON.stringify(commands, null, 1) },
      { kind: 'openocd-log', path: paths.log, content: log.map((one) => `${one}\n`).join('') },
      { kind: 'uart', path: paths.uart, content: uart.map((one) => `${JSON.stringify(one)}\n`).join('') },
      ...(crash ? [{ kind: 'crash', path: paths.crash, content: JSON.stringify(pick(crash, crashParts), null, 1) }] : []),
      ...(crash?.tasks?.length ? [{ kind: 'crash-code', path: paths.code, content: JSON.stringify(pick(crash, codeParts)) }] : []),
      ...(crash?.core ? [{ kind: 'core-dump', path: paths.core, content: crash.core }] : []),
      // The trace itself is kept as OpenOCD wrote it, for `esp-riscv-trace`. The texts are for this page.
      ...(trace ? [{ kind: 'riscv-trace', path: paths.raw, content: trace.raw }, { kind: 'riscv-trace-text', path: paths.trace, content: JSON.stringify(pick(trace, [...traceParts, 'stats']), null, 1) }] : []),
      ...(profile ? [{ kind: 'riscv-trace-profile', path: paths.profile, content: JSON.stringify(pick(profile, profileParts), null, 1) }, { kind: 'speedscope', path: paths.flame, content: JSON.stringify(profile.flame) }] : []),
      ...(cache ? [{ kind: 'cache-counters', path: paths.cache, content: JSON.stringify(pick(cache, cacheParts)) }] : []),
      ...(spots ? [{ kind: 'cache-hotspots', path: paths.spots, content: JSON.stringify({ about: spots.about, list: spots.list.map((one) => pick(one, spotParts)) }, null, 1) }] : []),
      ...(variables ? [{ kind: 'variables', path: paths.variables, content: JSON.stringify(pick(variables, variablesParts)) }] : []),
      // The bytes are a file of their own, as they were in the RAM.
      ...(heap ? [{ kind: 'heap', path: paths.heap, content: JSON.stringify(onlyHeap(heap)) }, { kind: 'heap-ram', path: paths.ram, content: heap.ram }] : []),
      ...(changes ? [{ kind: 'changes', path: paths.changes, content: JSON.stringify(pick(changes, changesParts), null, 1) }] : []),
      ...recordings.map((one, index) => ({ kind: 'traffic', path: places[index], content: JSON.stringify(pick(one, parts)) })),
    ];
    const manifest = { name, version, about, files: files.map(({ kind, path }) => ({ kind, path })) };
    return write([{ path: 'manifest.json', content: JSON.stringify(manifest, null, 2) }, ...files], new Date(about.saved));
  };

  const need = (good) => { if (!good) throw new Error('This session file is damaged.'); };
  const isText = (one) => typeof one === 'string';
  const list = (one, good) => need(Array.isArray(one) && one.every(good));
  const isObject = (one) => typeof one === 'object' && one !== null && !Array.isArray(one);
  const isSaid = (one) => isObject(one) && isText(one.level) && isText(one.text);

  // The page draws decoded values as they are, so none of them may hold markup.
  function plain(value) {
    if (isText(value)) need(!/[<>&"'`]/.test(value));
    else if (typeof value === 'object' && value !== null) for (const [key, one] of Object.entries(value)) {
      plain(key);
      plain(one);
    }
  }

  // What the page and the signals count on. A field that is not here is only shown.
  const isCount = (one) => Number.isSafeInteger(one) && one >= 0;
  const isBool = (one) => typeof one === 'boolean';
  const maybe = (good) => (one) => one === undefined || one === null || good(one);
  const has = (one, fields) => Object.entries(fields).every(([key, good]) => good(one[key]));
  const isBytes = (one) => isText(one) && /^[0-9a-f]*$/.test(one);
  const isBits = (one) => isText(one) && /^[01]*$/.test(one);
  const upTo = (last) => (one) => isCount(one) && one <= last;
  const begin = { clock: isCount, asked: isCount, due: isCount, ones: isCount, repeats: upTo(7), state: maybe(upTo(15)), last: maybe(upTo(7)) };
  const transfer = { t: Number.isFinite, done: isCount, size: isCount, clocks: isCount, bits: maybe(isCount), first: maybe(isCount), bytes: isBytes, begin: maybe((one) => isObject(one) && has(one, begin)), lost: maybe(isText), bad: maybe(isText) };
  const answer = { op: maybe(isCount), data: maybe(isCount), address: maybe(isCount) };
  const access = { register: isText, op: isCount, address: isCount, data: isCount, write: isBool, answer: maybe((one) => isObject(one) && has(one, answer)), program: maybe((one) => Array.isArray(one) && one.every(maybe(isCount))) };
  const sorts = { access, fetch: { for: (one) => one === -1 || isCount(one) }, select: { name: isText, value: isCount }, dtmcs: { data: maybe(isCount), answer: maybe(isCount) }, scan: { sent: isText, got: maybe(isText) } };
  const step = { address: maybe(isCount), number: maybe(isCount), size: maybe(isCount), count: maybe(isCount), store: maybe(isBool), writes: maybe(isBool), reads: maybe(isBool), busy: isBool };

  function checkRecording(one) {
    need(isObject(one) && isText(one.command) && /^(timing|details)$/.test(one.kind) && Number.isFinite(one.time) && one.time >= 0);
    list(one.output, isSaid);
    const { entries, items, groups } = one;
    for (const all of [entries, items, groups]) list(all, isObject);
    const within = (all) => (at) => Number.isInteger(at) && at >= 0 && at < all.length;
    const entry = within(entries);
    const item = within(items);
    need(entries.every((it) => /^(out|in)$/.test(it.way) && has(it, transfer)));
    need(items.every((it) => Object.hasOwn(sorts, it.k) && has(it, sorts[it.k])
      && has(it, { ir: isBool, from: entry, to: entry, back: maybe(entry), since: maybe(entry), carrier: maybe(item), first: isCount, last: isCount, bits: isCount, lead: maybe(isCount), width: maybe(isCount) })));
    need(groups.every((it) => isText(it.text) && Object.hasOwn(causes, it.cause) && isText(it.kind) && has(it, step)
      && has(it, { from: entry, to: entry, answer: maybe(item), words: maybe((all) => Array.isArray(all) && all.every(item)) })
      && Array.isArray(it.items) && it.items.length > 0 && it.items.every(item)));
    need(maybe((it) => isObject(it) && isCount(it.looks) && isCount(it.trips))(one.polls));
    if (one.messages !== undefined) list(one.messages, (it) => isObject(it) && ['file', 'function', 'text'].every((key) => isText(it[key])) && Number.isInteger(it.line));
    // These are the words of OpenOCD and of the reader, which are always escaped.
    const { command, output, messages, ...rest } = one;
    plain(rest);
    // Older files have other names for these steps, and two recordings are compared by them.
    for (const it of groups) it.text = renamed[it.text] ?? it.text;
  }
  const renamed = { __proto__: null, 'ask the hart to halt': 'request hart halt', 'ask the hart to run': 'request hart resume', 'ask whether the hart runs': 'read hart state', 'make memory writes visible (fence)': 'execute fence',
    'read register CSR 0xc22': 'read register vlenb', 'read register CSR 0xfb0': 'read register mtopi',
    'write 0x14': 'write hawindowsel', 'write 0x15': 'write hawindow' };

  const isSize = (one) => isCount(one) && one > 0;
  const deepest = 1000; // The flame graph goes down call by call.
  function checkFlame(one) {
    need(isObject(one) && isObject(one.shared));
    const { shared: { frames }, profiles } = one;
    list(frames, (it) => isObject(it) && isText(it.name));
    list(profiles, (it) => isObject(it) && Array.isArray(it.samples) && Array.isArray(it.weights) && it.samples.length === it.weights.length && it.weights.every(isSize)
      && it.samples.every((stack) => Array.isArray(stack) && stack.length <= deepest && stack.every((at) => isCount(at) && at < frames.length)));
    need(profiles.some(({ samples }) => samples.length > 0));
  }

  function checkHot(one) {
    need(isObject(one) && isSize(one.total));
    list(one.lines, (it) => isObject(it) && isText(it.function) && maybe(isText)(it.file) && maybe(isCount)(it.line) && isSize(it.count) && it.count <= one.lines[0].count && it.count <= one.total);
  }

  // The counts of the whole trace. Its names are only shown, as text.
  const kinds = ['load', 'store', 'branch', 'jump', 'alu', 'muldiv', 'float', 'atomic', 'csr', 'system', 'unknown'];
  const isPc = (one) => isText(one) && /^0x[0-9a-f]{1,8}$/.test(one);
  const maybeList = (all, good) => all === undefined || (Array.isArray(all) && all.every(good));
  function checkStats(one) {
    need(isObject(one));
    list(one.tables, (table) => isObject(table) && isSize(table.instructions) && isCount(table.distinct_pcs) && Array.isArray(table.cores) && table.cores.every(isCount)
      && isObject(table.branches) && isCount(table.branches.taken) && isCount(table.branches.not_taken)
      && isObject(table.kinds) && Object.entries(table.kinds).every(([kind, count]) => kinds.includes(kind) && isCount(count))
      && Array.isArray(table.mnemonics) && table.mnemonics.every((it) => isObject(it) && isText(it.mnemonic) && isCount(it.count))
      && maybeList(table.functions, (it) => isObject(it) && isText(it.function) && isSize(it.count))
      && Array.isArray(table.pcs) && table.pcs.every((it) => isObject(it) && isPc(it.pc) && isText(it.function) && maybe(isText)(it.file) && maybe(isCount)(it.line)
        && isText(it.mnemonic) && maybe(isCount)(it.size) && kinds.includes(it.kind) && isSize(it.count) && isCount(it.taken) && isCount(it.not_taken) && it.taken + it.not_taken <= it.count));
  }

  function checkCache(one) {
    need(isObject(one) && isText(one.target) && CacheParts.of(one.target) && isBool(one.own));
    const map = CacheParts.of(one.target);
    list(one.units, (it) => isCount(it) && it < map.units.length);
    need(one.units.length > 0 && new Set(one.units).size === one.units.length);
    // Older files do not have it.
    if (one.caches !== undefined) {
      const power = (least, highest) => (it) => isCount(it) && it >= least && it <= highest && Number.isInteger(Math.log2(it));
      list(one.caches, (it) => it === null || (isObject(it) && power(256, 2 ** 20)(it.size) && power(8, 256)(it.line)));
      need(one.caches.length === map.caches.length);
    }
    list(one.samples, (it) => isObject(it) && Number.isFinite(it.at) && Number.isFinite(it.took) && maybe(isText)(it.gap)
      && Array.isArray(it.values) && it.values.length === CacheParts.size(map) && it.values.every(upTo(2 ** 32 - 1)));
    need(one.samples.every((it, index) => index === 0 || it.at > one.samples[index - 1].at));
  }

  function checkVariables(one) {
    need(isObject(one) && isText(one.target) && Variables.of(one.target) && isBool(one.cut));
    list(one.symbols, (it) => isObject(it) && isText(it.name) && it.name.length > 0 && it.name.length <= 1000 && Variables.holds(one.target, it.address));
    const { length } = one.symbols;
    need(length > 0 && length <= Variables.most && new Set(one.symbols.map(({ address }) => address)).size === length);
    list(one.samples, (it) => isObject(it) && Number.isFinite(it.at) && Number.isFinite(it.took) && it.took >= 0 && maybe(isText)(it.gap)
      && Array.isArray(it.values) && it.values.length === length && it.values.every(upTo(2 ** 32 - 1)));
    need(one.samples.length > 0 && one.samples.length <= Variables.kept && one.samples.every((it, index) => index === 0 || it.at > one.samples[index - 1].at));
  }

  // Some code that wrote to memory, with its calls.
  const texts = (all) => Array.isArray(all) && all.every(isText);
  const isWriter = (one) => isObject(one) && has(one, { calls: texts, task: maybe(isText), core: maybe(isCount), interrupt: maybe(isBool),
    source: maybe((it) => isObject(it) && isCount(it.from) && isCount(it.line) && texts(it.lines)),
    earlier: maybe((all) => Array.isArray(all) && all.every((it) => isObject(it) && !it.earlier && isWriter(it))) });
  const isDamage = (one) => isObject(one) && has(one, { kind: (kind) => ['guard', 'size', 'head', 'link', 'list', 'twice'].includes(kind), at: isCount, text: maybe(isText),
    block: maybe((it) => isObject(it) && has(it, { address: isCount, size: maybe(isCount), name: maybe(isText), owner: maybe(isText) })) });

  const isSaved = (one) => isObject(one) && has(one, { broken: (value) => [null, 'guard', 'proved', 'likely', 'stopped', 'freed', 'twice'].includes(value), at: maybe(isCount), next: maybe(isText), lost: texts, again: maybe(isBool),
    before: (all) => Array.isArray(all) && all.every((it) => isObject(it) && has(it, { address: isCount, size: isCount, owner: maybe(isText), global: isBool, used: isBool, text: maybe(isText) })) })
    && (one.broken === null || isCount(one.at));

  const isSpoiled = (all) => Array.isArray(all) && all.every((one) => isObject(one) && has(one, { task: isText, at: isCount, top: isCount, stack: isCount, end: isCount, text: maybe(isText), ahead: isCount,
    before: maybe((it) => isObject(it) && isText(it.name) && isBool(it.inside)) }));
  const isStacks = (all) => Array.isArray(all) && all.every((one) => isObject(one) && isText(one.task) && isCount(one.size) && one.size > 0 && upTo(one.size)(one.left));
  const isWaits = (all) => Array.isArray(all) && all.every((one) => isObject(one) && isBool(one.ends) && Array.isArray(one.steps) && one.steps.length > 0 && one.steps.every((it) => isObject(it)
    && has(it, { task: isText, mutex: maybe(isText), at: isCount, name: maybe(isText), file: maybe(isText), line: maybe(isCount), look: maybe((look) => Array.isArray(look) && look.length === 2 && look.every(isCount)) })));

  const isPlace = (one) => isObject(one) && has(one, { task: maybe(isText), name: maybe(isText), file: maybe(isText), line: maybe(isCount), look: maybe((look) => Array.isArray(look) && look.length === 2 && look.every(isCount)), bits: maybe(upTo(0xffffff)), all: maybe(isBool) });
  const isObjects = (all) => Array.isArray(all) && all.every((one) => isObject(one) && has(one, { at: isCount, name: maybe(isText), kind: (kind) => ['queue', 'semaphore', 'mutex', 'events', 'spinlock'].includes(kind),
    count: maybe(isCount), length: maybe(isCount), size: maybe(isCount), times: maybe(isCount), recursive: maybe(isBool), bits: maybe(upTo(0xffffff)), core: maybe(isCount), holder: maybe(isPlace),
    items: maybe((items) => texts(items) && items.every((it) => /^([0-9a-f]{2})+$/.test(it))) })
    && [one.senders, one.receivers].every((each) => Array.isArray(each) && each.every(isPlace)));

  const areSome = (all, good) => Array.isArray(all) && all.length > 0 && all.every((one) => isObject(one) && has(one, good));
  const watched = { task: maybe(isText), user: maybe(isText), core: maybe(isCount), own: maybe(isCount), priority: maybe(isCount), ticks: maybe(isCount), state: maybe(isText), name: maybe(isText), file: maybe(isText), line: maybe(isCount),
    look: maybe((look) => Array.isArray(look) && look.length === 2 && look.every(isCount)) };
  const isWatchdog = (one) => isObject(one) && areSome(one.running, watched)
    && (one.kind === 'task' ? areSome(one.late, watched) && maybe(texts)(one.ready) : one.kind === 'interrupt' && ['critical', 'interrupt', 'off'].includes(one.inside));
  const isSigns = (one) => isObject(one) && has(one, { watchdog: maybe(isWatchdog), unsaved: maybe((it) => isObject(it) && ['space', 'none', 'kept', 'failed'].includes(it.kind) && maybe(isCount)(it.size)),
    reset: maybe((it) => isObject(it) && ['lockup', 'loop', 'power', 'cut', 'watchdog'].includes(it.kind) && isText(it.name) && isCount(it.times) && texts(it.pcs) && maybe(isBool)(it.later)) });

  // The tasks of a crash and the code of their calls.
  function checkCode(one) {
    need(isObject(one));
    const line = { file: maybe(isText), line: maybe(isCount) };
    const areFrames = (all) => Array.isArray(all) && all.every((each) => isObject(each) && has(each, { pc: isCount, name: maybe(isText), code: maybe(isCount), at: maybe(isCount), label: maybe(isText), note: maybe(isText), ...line }));
    list(one.tasks, (it) => isObject(it) && isText(it.name) && isBool(it.crashed)
      && Array.isArray(it.registers) && it.registers.every((each) => isObject(each) && has(each, { name: isText, value: upTo(0xffffffff) }))
      && areFrames(it.frames) && maybe((trail) => isObject(trail) && [trail.origin, trail.stack, trail.last].every(areFrames) && maybe(areFrames)(trail.heap))(it.trail));
    list(one.functions, (it) => isObject(it) && isText(it.name) && isCount(it.address)
      && Array.isArray(it.code) && it.code.length > 0 && it.code.every((each) => isObject(each) && has(each, { address: isCount, word: isText, text: isText, ...line }))
      && Array.isArray(it.sources) && it.sources.every((each) => isObject(each) && has(each, { file: isText, name: isText, text: maybe(isText), problem: maybe(isText) })));
    return pick(one, codeParts);
  }

  function checkChanges(one) {
    need(isText(one.name) && [1, 2, 4].includes(one.size));
    const value = upTo(2 ** (8 * one.size) - 1);
    const code = { name: maybe(isText), file: maybe(isText), line: maybe(isCount), text: maybe(isText), rom: maybe(isBool) };
    list(one.rows, (it) => isObject(it) && has(it, { pc: isCount, writes: isSize, was: value, now: value, at: isCount })
      && isObject(it.by) && has(it.by, { ...code, caller: maybe((caller) => isObject(caller) && has(caller, code)) }));
    need(one.rows.length > 0 && maybe((it) => isWriter(it) && value(it.was) && value(it.now))(one.by));
  }

  const rowFields = { name: maybe(isText), type: isText, at: isCount, size: isCount, depth: isCount, value: maybe(isText), to: maybe(isCount) };
  const decodedFields = { type: isText, count: maybe(isCount), of: maybe(isCount), path: maybe(isText), task: maybe(isText), needs: maybe(isCount), text: maybe(isText), says: maybe(texts), more: maybe(isBool),
    rows: maybe((all) => Array.isArray(all) && all.every((it) => isObject(it) && has(it, rowFields))) };
  const ownerFields = { kind: isText, root: (root) => ['task', 'global', 'nobody'].includes(root), name: isText, from: maybe(isCount) };
  function checkHeap({ address, typed, heaps }, ram) {
    need(isCount(address) && isBool(typed));
    list(heaps, (heap) => isObject(heap) && has(heap, { name: isText, start: isCount, size: isCount, unread: maybe(isBool), problem: maybe(isText), doubt: maybe(isText), blocks: Array.isArray }));
    for (const { start, size, free, low, problem, blocks } of heaps) {
      need(!blocks.length || problem || (isCount(free) && isCount(low)));
      let end = Math.max(start, address);
      for (const one of blocks) {
        need(isObject(one) && has(one, { address: isCount, size: isSize, free: isBool, heap: maybe(isBool), top: maybe(isCount),
          guard: maybe((it) => isObject(it) && isCount(it.asked) && isBool(it.good)),
          owner: maybe((it) => isObject(it) && has(it, ownerFields) && (it.kind !== 'stack' || isCount(one.top))),
          decoded: maybe((it) => isObject(it) && has(it, decodedFields)) }));
        need(one.address >= end);
        end = one.address + one.size;
      }
      need(end <= Math.min(start + size, address + ram.length) || !blocks.length);
    }
  }

  function checkSpots(one) {
    need(isText(one.about));
    const range = (it) => isObject(it) && has(it, { middle: isCount, least: isCount, most: isCount }) && it.least <= it.middle && it.middle <= it.most;
    const part = (it) => Number.isFinite(it) && it >= 0 && it <= 1.001;
    list(one.list, (it) => isObject(it) && has(it, { name: isText, address: isCount, share: maybe(part), score: maybe(part), why: maybe((why) => ['waiting', 'quiet', 'slow', 'stopped', 'cleared'].includes(why)), calls: maybe(isCount), fills: maybe(range), reads: maybe(range), code: maybe(range) })
      && Boolean(it.fills) === Boolean(it.reads));
  }

  SessionFile.read = async (blob) => {
    const open = await read(blob, most);
    const load = async (path, raw) => {
      const bytes = await open(path);
      need(bytes);
      return raw ? bytes : new TextDecoder().decode(bytes);
    };
    const parse = (text) => {
      try {
        return JSON.parse(text);
      } catch {
        return need(false);
      }
    };
    const start = await open('manifest.json');
    const manifest = start && parse(new TextDecoder().decode(start));
    if (manifest?.name !== name) throw new Error('This zip file is no session of ESP Debug Lab.');
    if (manifest.version !== version) throw new Error('This session was saved by another version of ESP Debug Lab, which this one cannot read.');
    const { about, files } = manifest;
    need(isObject(about) && ['chip', 'openocd', 'saved'].every((key) => isText(about[key])));
    list(files, (one) => isObject(one) && isText(one.kind) && isText(one.path));
    need(new Set(files.map(({ path }) => path)).size === files.length);
    const known = { commands: [], 'openocd-log': [], uart: [], crash: [], 'crash-code': [], 'core-dump': [], 'riscv-trace': [], 'riscv-trace-text': [], 'riscv-trace-profile': [], speedscope: [], 'cache-counters': [], 'cache-hotspots': [], variables: [], heap: [], 'heap-ram': [], changes: [], traffic: [] };
    const others = files.filter(({ kind }) => !Object.hasOwn(known, kind)).map(({ path }) => path);
    for (const { kind, path } of files) if (Object.hasOwn(known, kind)) known[kind].push([path, await load(path, /^(riscv-trace|core-dump|heap-ram)$/.test(kind))]);
    const linesOf = (kind) => known[kind].flatMap(([, text]) => text.split('\n').slice(0, text === '' || text.endsWith('\n') ? -1 : undefined));

    const heard = linesOf('uart').map(parse);
    list(heard, (one) => isObject(one) && Number.isFinite(one.t) && isText(one.text));
    const uart = heard.map(({ t, text }) => ({ t, text }));
    const [said = null] = known.crash.map(([, text]) => parse(text));
    need(said === null || (isObject(said) && (said.from === 'heap' ? isDamage(said.damage) : said.from === 'halt' ? isText(said.tool) : said.from === 'log' ? isSigns(said.signs) : sources.includes(said.from) && isText(said.tool) && isText(said.text)) && has(said, { damage: maybe(isDamage), heap: maybe(isSaved), waits: maybe(isWaits), spoiled: maybe(isSpoiled), smashed: maybe((one) => isObject(one) && has(one, { task: isText, at: isCount, value: isCount })), stacks: maybe(isStacks), objects: maybe(isObjects), signs: maybe(isSigns), watchdog: maybe(isWatchdog), by: maybe((one) => [one].flat().every(isWriter)), info: maybe(isText), left: maybe(isCount), trace: maybe((value) => ['used', 'unused', 'open', 'none'].includes(value)) })));
    const only = (kind) => {
      need(known[kind].length < 2);
      return known[kind][0]?.[1];
    };
    const core = only('core-dump');
    need(core === undefined || said !== null);
    const code = only('crash-code');
    need(code === undefined || said !== null);
    const crash = said && { ...pick(said, crashParts), ...(core && { core }), ...(code !== undefined && checkCode(parse(code))) };
    const [raw, text, words, flame] = ['riscv-trace', 'riscv-trace-text', 'riscv-trace-profile', 'speedscope'].map(only);
    need((raw === undefined) === (text === undefined) && (words === undefined) === (flame === undefined));
    const counts = only('cache-counters');
    const cache = counts === undefined ? null : pick(parse(counts) ?? {}, cacheParts);
    if (cache) checkCache(cache);
    const searched = only('cache-hotspots');
    const spots = searched === undefined ? null : pick(parse(searched) ?? {}, spotsParts);
    if (spots) {
      checkSpots(spots);
      spots.list = spots.list.map((one) => pick(one, spotParts));
    }
    const seen = only('variables');
    const variables = seen === undefined ? null : pick(parse(seen) ?? {}, variablesParts);
    if (variables) {
      checkVariables(variables);
      variables.symbols = variables.symbols.map((one) => pick(one, ['name', 'address']));
      variables.samples = variables.samples.map((one) => pick(one, ['at', 'took', 'values', 'gap']));
    }
    const [layout, ram, writes] = ['heap', 'heap-ram', 'changes'].map(only);
    need((layout === undefined) === (ram === undefined));
    let heap = null;
    if (layout !== undefined) {
      heap = pick(parse(layout) ?? {}, heapParts);
      checkHeap(heap, ram);
      heap = { ...onlyHeap(heap), ram };
    }
    const changes = writes === undefined ? null : pick(parse(writes) ?? {}, changesParts);
    if (changes) checkChanges(changes);
    let trace = null;
    let profile = null;
    if (text !== undefined) {
      const one = parse(text);
      need(isObject(one) && traceParts.every((key) => isText(one[key])));
      if (one.stats !== undefined) checkStats(one.stats);
      trace = { ...pick(one, [...traceParts, 'stats']), raw };
    }
    if (flame !== undefined) {
      const one = parse(words);
      need(isObject(one) && isText(one.about) && maybe(isText)(one.problem));
      if (one.hot !== undefined) checkHot(one.hot);
      profile = { ...pick(one, profileParts), flame: parse(flame) };
      checkFlame(profile.flame);
    }
    need(known.traffic.length > 0 || said !== null);
    const recordings = new Map(known.traffic.map(([path, text]) => [path, parse(text)]));
    for (const [path, one] of recordings) {
      need(isObject(one));
      recordings.set(path, pick(one, parts));
      checkRecording(recordings.get(path));
    }
    const commands = known.commands.flatMap(([, text]) => parse(text));
    list(commands, (one) => isObject(one) && isText(one.command) && maybe(Number.isFinite)(one.at) && (one.traffic === null || recordings.has(one.traffic)));
    for (const one of commands) list(one.output, isSaid);
    return {
      about, others, recordings: [...recordings.values()], log: linesOf('openocd-log'), uart, crash, trace, profile, cache, spots, variables, heap, changes,
      lines: commands.map((one) => ({ ...pick(one, spoken), recording: recordings.get(one.traffic) ?? null })),
    };
  };
}
if (typeof module !== 'undefined') module.exports = SessionFile;
