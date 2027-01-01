// The ESP debug page without a chip. Real recordings of an ESP32-C5 are decoded and compared
// with OpenOCD's own log, and a stand-in replays them for the server.
'use strict';
const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LogReader, Traffic, memoryInstruction, registerName } = require('../web/esp-traffic.js');
const { checkSignals } = require('./signals.js');
const { Esp, checkCommand, find, installed, readHelp } = require('../server/esp.js');
const EspMap = require('../web/esp-map.js');
const { addressOf, codeInRam } = require('../server/program.js');
const { createServer } = require('../server/server.js');
const EspTime = require('../web/esp-time.js');
const { batch } = require('./esp/adapter.js');
const { layout, makeHeap } = require('./esp/heap.js');
const makeElf = require('./esp/elf.js');
const place = require('./esp/place.js');

const recording = (kind) => JSON.parse(fs.readFileSync(path.join(__dirname, 'esp', `c5-${kind}.json`), 'utf8'));
const taps = { lead: 1, tail: 0, watchdogs: [0x60008064, 0x600b1c18] };
const accesses = (items) => items.filter((one) => one.k === 'access');

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'esp-debug-lab-esp-test-'));
// Sessions keep their files below this folder too, so that other tests cannot change their number.
process.env.TMPDIR = folder;
let server;
let base;
before(async () => {
  server = createServer({ key: 'test', place: place(folder) });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  server.closeAllConnections();
  fs.rmSync(folder, { recursive: true, force: true });
});
async function ask(name, value = {}) {
  const response = await fetch(`${base}/api/esp/${name}`, { method: 'POST', headers: { Origin: base, 'X-Lab-Key': 'test' }, body: value instanceof Uint8Array ? value : JSON.stringify(value) });
  return { status: response.status, ...await response.json() };
}

test('a chip behind an ESP USB Bridge can be used, and the Bridge keeps its own speed', async () => {
  const board = (await ask('find')).boards.find((one) => one.files[0].endsWith('-bridge.cfg'));
  const { id, status, target, speed, error } = await ask('connect', { board: board.id });
  assert.deepEqual([status, target, speed], [200, 'esp32c2', 24000], error);
  assert.equal((await ask('command', { id, command: 'adapter speed 5000' })).speed, 24000);
  await ask('close', { id });
});

test('ESP_OPENOCD can name a folder with OpenOCD built from source, or the one make install wrote', async () => {
  const saved = process.env.ESP_OPENOCD;
  try {
    for (const [name, files] of [['tree', ['src/openocd', 'tcl/esp-config.json', 'tools/esp_detect_config.py']], ['prefix', ['bin/openocd', 'share/openocd/scripts/esp-config.json', 'share/openocd/espressif/tools/esp_detect_config.py']]]) {
      const root = path.join(folder, name);
      for (const file of files) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), '');
      }
      process.env.ESP_OPENOCD = root;
      const found = await installed();
      assert.deepEqual([found.file, found.scripts, found.detect, found.own], [path.join(root, files[0]), path.dirname(path.join(root, files[1])), path.join(root, files[2]), ['-s', path.dirname(path.join(root, files[1]))]]);
    }
    process.env.ESP_OPENOCD = path.join(folder, 'tree', 'tcl');
    await assert.rejects(installed(), /has no built OpenOCD/);
  } finally {
    if (saved === undefined) delete process.env.ESP_OPENOCD;
    else process.env.ESP_OPENOCD = saved;
  }
});

test('the log is read in any pieces, and a broken entry is marked', () => {
  const text = 'Setting divisor to 1\n.\nWrote 2 of 2 bytes:\n:w 2 2d 0a\n010 rep1 000 flush\nRead 1 of 1 bytes (1 (3 bits) were pending): \n:r 1\n05\n';
  for (const size of [1, 7, 1000]) {
    const reader = new LogReader();
    for (let at = 0; at < text.length; at += size) reader.add(text.slice(at, at + size), at);
    const [out, back] = reader.take();
    assert.deepEqual([out.way, out.done, out.size, out.bytes, out.bad], ['out', 2, 2, '2d0a', undefined]);
    assert.equal(back.bits, 3);
    assert.equal(reader.take().length, 0);
  }
  // The line about the speed ends with a full stop on the next line, before the next entry.
  const glued = new LogReader();
  glued.add('Setting divisor to 4\n.Wrote 1 of 1 bytes:\n:w 1 0a\n000 flush\n', 0);
  assert.equal(glued.take().length, 1);
  const reader = new LogReader();
  reader.add('Wrote 2 of 2 bytes:\n:w 2 2d 0a\n010 rep1 000 000\nWrote 1 of 1 bytes:\nWrote 1 of 1 bytes:\n:w 1 0a\n000 flush\n', 0);
  assert.deepEqual(reader.take().map((one) => one.bad), ['unreadable', 'cut off', undefined]);
});

test('every scan that OpenOCD lists in its own log was decoded with the same bits', () => {
  const { entries, log } = recording('details');
  const { items, entries: read } = new Traffic(taps).take(entries);
  assert.equal(read.filter((one) => one.lost).length, 0);
  const mine = items.filter((one) => one.k === 'access' || one.k === 'fetch');
  const listed = log.map((one) => /\b44b ([-rw]) ([0-9a-f]{8}) @([0-9a-f]+) -> (\S)(?: ([0-9a-f]{8}) @)?/.exec(one.text)).filter(Boolean);
  assert.ok(listed.length > 1000, `only ${listed.length} scans`);
  // OpenOCD does not list every scan, but those that it lists are in order.
  let at = 0;
  let answers = 0;
  for (const [index, [, op, data, address, , answer]] of listed.entries()) {
    const wanted = [{ '-': 0, r: 1, w: 2 }[op], parseInt(data, 16), parseInt(address, 16)];
    const found = (one) => (one.k === 'fetch' ? wanted.every((value) => value === 0) : one.op === wanted[0] && one.data === wanted[1] && one.address === wanted[2]);
    const start = at;
    while (at < mine.length && !found(mine[at])) ++at;
    assert.ok(at < mine.length, `scan ${index} of OpenOCD, ${op} ${data} @${address}, was not decoded after ${start}`);
    // The answer in this scan belongs to the access before it.
    const own = mine[at].k === 'fetch' && mine[at].answer ? mine[at] : mine[at - 1];
    if (answer && own?.answer && own.answer.data !== null) {
      assert.equal(own.answer.data, parseInt(answer, 16), `the answer in scan ${index}`);
      ++answers;
    }
    ++at;
  }
  assert.ok(answers > 500, `only ${answers} answers`);
});

test('the signals of a live session say the same as its accesses', () => {
  const whole = new Traffic(taps).take(structuredClone(recording('timing').entries));
  assert.ok(checkSignals(whole) > 500);
});

test('the decoder needs no break between two calls', () => {
  const { entries } = recording('timing');
  const whole = new Traffic(taps).take(structuredClone(entries));
  const parts = new Traffic(taps);
  const items = [];
  for (let at = 0; at < entries.length; at += 101) items.push(...parts.take(structuredClone(entries.slice(at, at + 101))).items);
  const short = (one) => `${one.k} ${one.register} ${one.data}`;
  assert.deepEqual(items.map(short), whole.items.map(short));
  assert.equal(accesses(whole.items).filter((one) => !one.answer).length, 0);
  assert.equal(whole.items.filter((one) => one.k === 'scan' && one.bits > 64).length > 0, true, 'the scan of the chain is no access');
});

test('a long batch is followed, although the driver reads before it sent everything', () => {
  for (const mix of [(index) => Math.imul(index + 1, 2654435761) >>> 0, (index) => (index % 2 ? 0xffffffff : 0)]) {
    const scans = Array.from({ length: 256 }, (_, index) => ({ op: 2, data: mix(index), address: 4 }));
    const start = () => Object.assign(new Traffic({ lead: 1 }), { selected: 'dmi' });
    const entries = batch(scans);
    const { items, entries: read } = start().take(structuredClone(entries));
    assert.equal(read.filter((one) => one.lost).length, 0);
    const mine = accesses(items);
    assert.deepEqual(mine.map(({ op, data, address }) => ({ op, data, address })), scans);
    assert.ok(mine.slice(0, -1).every((one) => one.answer.data === one.data));
    // A count that the next transfer does not explain still means that something is missing.
    const wrong = structuredClone(entries);
    wrong.find((one) => one.way === 'in').bits += 1;
    assert.ok(start().take(wrong).entries.some((one) => one.lost));
  }
});

test('after a gap nothing is guessed until the TAPs are reset', () => {
  const { entries } = recording('timing');
  const some = structuredClone(entries.slice(0, 40));
  const out = some.findIndex((one, index) => index > 4 && one.way === 'out');
  some[out].done -= 1;
  const result = new Traffic(taps).take(some);
  assert.equal(result.entries[out].lost, 'partly sent');
  assert.ok(result.entries.slice(out).every((one) => one.lost));
  assert.ok(result.items.every((one) => one.from <= out));
  // Five clocks with TMS = 1, twice, are 2 f in the adapter's code for TMS and a repeat.
  const traffic = new Traffic(taps);
  assert.ok(traffic.take([{ way: 'out', done: 1, size: 1, bytes: 'ba', t: 0 }]).entries[0].lost);
  assert.equal(traffic.take([{ way: 'out', done: 3, size: 3, bytes: '222222', t: 0 }]).entries[0].lost, undefined);
  assert.ok(traffic.take([{ way: 'in', done: 1, size: 1, bits: 9, bytes: '00', t: 0 }]).entries[0].lost, 'another count of bits');
});

test('a step is put into pieces with a reason, and no access gets lost', () => {
  const { commands, entries } = recording('timing');
  const traffic = new Traffic({ ...taps, watchdogs: [0x60008064, 0x60008048, 0x6000807c, 0x60009064, 0x60009048, 0x6000907c, 0x600b1c18, 0x600b1c00, 0x600b1c20, 0x600b1c1c, 0x600b1c30] });
  for (const { command, begin, end } of commands) {
    const { items, groups, entries: read } = traffic.take(structuredClone(entries.filter((one) => one.t >= begin && one.t <= end)));
    assert.deepEqual(groups.flatMap((one) => one.items).sort((one, other) => one - other), items.map((_, index) => index), command);
    if (command !== 'step') continue;
    assert.ok(groups.filter((one) => one.cause === 'watchdogs').length >= 10);
    assert.ok(groups.some((one) => one.text === 'request hart resume'));
    const recorded = { time: end - begin, entries: read.map((one) => ({ ...one, t: one.t - begin })), items, groups, speed: 24000 };
    const sum = EspTime.summary(recorded);
    // The parts are the whole, whichever way it is cut.
    for (const key of ['causes', 'kinds']) assert.equal(sum[key].reduce((total, one) => total + one.time, 0), end - begin);
    assert.equal(sum.causes[0].name, 'watchdogs');
    assert.ok(sum.trips >= 100 && sum.trips <= 160, `${sum.trips} round trips`);
    assert.ok(sum.least < 1000, 'the clocks need less than 1 ms');
  }
});

test('a command without traffic belongs to OpenOCD alone', () => {
  const sum = EspTime.summary({ time: 300, entries: [], items: [], groups: [], speed: null });
  assert.deepEqual(sum.causes.map((one) => [one.name, one.time, one.share]), [['openocd', 300, 1]]);
  assert.equal(sum.trips, 0);
  assert.equal(sum.least, null);
});

test('small instructions and registers get their names', () => {
  assert.equal(memoryInstruction(0x00942223), null, 'an offset is not what OpenOCD writes');
  assert.deepEqual(memoryInstruction(0x00942023), { store: true, size: 4, base: 8, other: 9 });
  assert.deepEqual(memoryInstruction(0x00042483), { store: false, size: 4, base: 8, other: 9 });
  assert.equal(memoryInstruction(0x00100073), null);
  assert.deepEqual([registerName(0x100a), registerName(0x7b1), registerName(0x7ff)], ['a0', 'dpc', 'CSR 0x7ff']);
});

test('every command of the help is passed on, and mistakes are explained', () => {
  assert.equal(checkCommand('dump_image {/tmp/my  dump.bin} 0x0 4', new Set(['dump_image'])), 'dump_image {/tmp/my  dump.bin} 0x0 4', 'a file name keeps its spaces');
  const help = readHelp(fs.readFileSync(path.join(__dirname, 'esp', 'help.txt'), 'utf8'));
  const one = (name) => help.find((other) => other.name === name);
  assert.equal(one('flash erase_address').usage, "['pad'] ['unlock'] address length");
  assert.match(one('esp apptrace').usage, /^\(start .* \(dump <destination>\)$/);
  assert.match(one('esp apptrace').text, /^App Tracing: .* status\.$/);
  assert.equal(one('esp32c5 riscv dmi_read').usage, 'address');
  assert.equal(one('esp32c5 esp riscv_trace info').usage, '');
  const known = new Set(help.map(({ name }) => name.split(' ')[0]));
  const check = (command) => checkCommand(command, known);
  for (const good of ['halt', 'mww 0x40800000 1', 'reg a0 0x5', 'flash erase_address 0x3f0000 0x1000', 'esp32c5 set_reg {a0 5}', 'program_esp /tmp/a.bin 0x10000 verify']) assert.equal(check(good), good);
  assert.equal(check(' flash  probe 0 '), 'flash probe 0');
  for (const [bad, reason] of [['', /Type a command/], [undefined, /Type a command/], ['halt; exec ls', /one command/], ['reg [exec ls]', /one command/], ['mdw $x', /one command/], ['halt\nexec ls', /one command/], ['halt\x1a', /one command/],
    ['halt} {', /do not match/], ['echo {', /do not match/], ['shutdown', /End session/], ['exit', /End session/], ['debug_level 1', /level 2, 3 or 4/], ['espusbjtag log x', /reads both logs/], ['exec ls', /knows no command exec/]]) {
    assert.throws(() => check(bad), reason, String(bad));
  }
});

test('only chips with a known adapter and a real board file are offered', async () => {
  const boards = await find(place(folder));
  assert.deepEqual(boards.map((one) => [one.target, one.files, one.location]), [['esp32c5', ['board/esp32c5-builtin.cfg'], '0-1'], ['esp32s3', ['board/esp32s3-builtin.cfg'], '0-1'], ['esp32c2', ['board/esp32c2-bridge.cfg'], '0-2']]);
});

// The folders of running sessions. The reader may have one open while the tests run.
const left = () => fs.readdirSync(os.tmpdir()).filter((one) => /^esp-debug-lab-esp-(?!test)/.test(one)).length;

test('a session finds the chip, records commands and ends', async () => {
  const start = left();
  assert.match((await ask('connect', { board: 5 })).error, /out of date/);
  const found = await ask('find');
  assert.equal(found.boards.length, 3);
  assert.ok(!JSON.stringify(found).includes('not for the page'));
  assert.match((await ask('connect', { board: found.boards[1].id })).error, /esp32s3 has another one/);

  const session = await ask('connect', { board: found.boards[0].id });
  assert.equal(session.status, 200, session.error);
  assert.equal(session.state.running, true);
  assert.equal(session.speed, 24000);
  assert.ok(session.log.some((one) => /serial \(not shown\)/.test(one)));
  assert.ok(session.log.every((one) => !/^[01] |Notification/.test(one)));
  assert.deepEqual(session.registers, ['ra', 'a1', 'mstatus']);
  assert.ok(!JSON.stringify(session).includes('AA:BB'), 'the serial number stays on the server');
  const { id, recording: first } = session;
  assert.equal(first.command, 'connect');
  assert.deepEqual(first.groups.map((one) => one.text), ['look for the chips on the wire', 'check the debug module', 'set up the debug module', 'check hart features']);
  assert.ok(first.output.some((one) => /Base speed/.test(one.text)));
  assert.ok(first.entries.every((one) => !one.lost && one.t >= 0 && one.t <= first.time));
  assert.ok(session.commands.some((one) => one.name === 'flash probe'));
  assert.equal((await ask('command', { id: 'another', command: 'halt' })).status, 410);
  assert.match((await ask('command', { id, command: 'halt; exec ls' })).error, /one command/);

  const halt = await ask('command', { id, command: 'halt' });
  assert.equal(halt.status, 200, halt.error);
  assert.deepEqual([halt.state.running, halt.state.pc], [false, 0x40800dbe]);
  assert.equal(halt.entries.filter((one) => one.lost).length, 0);
  const { commands, entries } = recording('timing');
  const inside = ({ begin, end }) => entries.filter((one) => one.t >= begin && one.t <= end);
  assert.deepEqual(halt.entries.map((one) => one.bytes), inside(commands.find((one) => one.command === 'halt')).map((one) => one.bytes));
  assert.ok(halt.entries.every((one, index) => one.t >= (halt.entries[index - 1]?.t ?? 0) && one.t <= halt.time));

  const seen = await ask('inspect', { id });
  assert.equal(seen.entries, undefined, 'the traffic for the page itself is not shown');
  assert.equal(seen.registers.find((one) => one.name === 'pc').value, 0x40800dbe);
  assert.equal(seen.where, null);
  assert.equal(seen.points.triggers, 2, 'the breakpoints of an earlier debugger are not cleared');

  assert.equal((await ask('command', { id, command: 'debug_level 4' })).debugLevel, 4);
  const step = await ask('command', { id, command: 'step' });
  assert.equal((await ask('command', { id, command: 'debug_level 2' })).debugLevel, 2);
  assert.deepEqual([step.kind, step.level], ['details', 4]);
  // OpenOCD must not seem to say what only the page asked for.
  assert.ok(step.log.every((one) => !/^[01] |command - capture/.test(one)), 'the questions of the page are in the log');
  await ask('inspect', { id });
  assert.deepEqual((await ask('state', { id })).log, []);
  assert.ok(step.output.every((one) => !/^0 |configuration_output_handler/.test(one.text)), 'the answer is there twice');
  assert.ok(step.log.some((one) => /^Debug: .*handle_step_command/.test(one)), 'the log holds the debug lines');
  assert.equal(step.placed, true, 'both logs name the same transfers');
  assert.ok(step.messages.some((one) => one.function === 'log_dmi_decoded'));
  assert.ok(step.messages.every((one, index) => one.before >= (step.messages[index - 1]?.before ?? 0)));

  const failed = await ask('command', { id, command: 'reg nothing' });
  assert.equal(failed.failed, true);
  assert.match(failed.output[0].text, /not found/);

  const load = (elf) => fetch(`${base}/api/esp/elf?id=${id}&name=hello.elf`, { method: 'POST', headers: { Origin: base, 'X-Lab-Key': 'test' }, body: elf });
  assert.equal((await load(makeElf('elsewhere', 0x20000000, [0x01, 0x00, 0x82, 0x80]))).status, 200);
  assert.equal((await ask('inspect', { id })).where.missing, true, 'the pc is in no function of another program');
  // Four times c.nop, so its bytes are compared with those that the chip has at the pc.
  assert.equal((await load(makeElf('app_main', seen.registers.find((one) => one.name === 'pc').value - 2, Array(4).fill([0x01, 0x00]).flat()))).status, 200);
  assert.match((await (await load(Buffer.from('nothing that is known'))).json()).error, /This is no ELF file/);
  const { where } = await ask('inspect', { id });
  assert.deepEqual([where.name, where.code.length, where.same], ['app_main', 4, seen.code[0] === 1]);

  // The code in RAM tells whether this is the app on the chip. A breakpoint does not change that.
  const fits = async (code, place = 0x40800dbc) => (await (await load(makeElf('app_main', place, code))).json()).fits;
  const jumps = Array(1200).fill([0x01, 0xa0]).flat();
  await ask('command', { id, command: 'bp 0x40800dbe 2' });
  assert.equal(await fits(jumps), 'code');
  await ask('command', { id, command: 'rbp all' });
  assert.equal(await fits([...jumps.slice(0, -2), 0x01, 0x00]), false, 'the last instruction differs');
  assert.equal(await fits([...jumps, 0x01, 0xa0]), 'code');
  assert.equal(await fits([...jumps, 0x01, 0x00]), false, 'the last half word differs');
  assert.equal((await ask('inspect', { id })).fits, false);
  // Reading flash could make an app crash, so a file without code in RAM is not compared.
  assert.equal(await fits(jumps, 0x42000000), null);
  await ask('command', { id, command: 'reset halt' });
  assert.equal(await fits(jumps), null, 'the app is not loaded while the chip is in ROM');

  // The button of the board takes the USB port away for a moment. OpenOCD finds it again.
  for (const command of ['bp 0x42000000 2 hw', 'bp 0x40800dbe 2', 'reg a1 force']) await ask('command', { id, command });
  const pressed = await ask('state', { id });
  assert.deepEqual([pressed.state.running, pressed.points.list.map((one) => one.hard)], [true, [true]]);
  assert.match(pressed.log.join(' '), /set 1 hardware trigger again.*removed 1 software breakpoint/);
  const after = await ask('command', { id, command: 'halt' });
  assert.ok(after.entries.length > 0 && after.entries.every((one) => !one.lost), 'the traffic is no longer recorded');
  // A pulled cable ends the session with a reason.
  await ask('command', { id, command: 'reg a0 force' });
  const lost = await ask('state', { id });
  assert.equal(lost.status, 410);
  assert.match(lost.error, /USB connection to the chip was lost/);
  assert.ok(lost.log.some((one) => /failed to revive USB/.test(one)), 'the last lines of OpenOCD are gone');
  // The next request waits until the lost session is gone. Nobody has to close it.
  await ask('close', { id });
  assert.equal(left(), start);
});

test('only code that lies in RAM as a whole is compared', () => {
  const isRam = (address, bytes) => EspMap.at('esp32p4', address, bytes) === 'RAM';
  const code = Array(8).fill(1);
  assert.equal(codeInRam(makeElf('f', 0x5010fff8, code), isRam)?.bytes.length, 8);
  assert.equal(codeInRam(makeElf('f', 0x5010fffc, code), isRam), null, 'the end lies in the peripherals');
});

test('the hash that an app keeps tells builds apart', async () => {
  const code = Array(8).fill([0x01, 0xa0]).flat();
  const elf = makeElf('app_main', 0x40800dbc, code, 0x4080bf00);
  process.env.STAND_IN_HASH = `0x4080bf00 ${createHash('sha256').update(elf).digest('hex').slice(0, 9)}`;
  try {
    const { boards } = await ask('find');
    const { id } = await ask('connect', { board: boards[0].id });
    await ask('command', { id, command: 'halt' });
    const load = async (file) => (await (await fetch(`${base}/api/esp/elf?id=${id}&name=app.elf`, { method: 'POST', headers: { Origin: base, 'X-Lab-Key': 'test' }, body: file })).json()).fits;
    assert.equal(await load(makeElf('app_mine', 0x40800dbc, code, 0x4080bf00)), false, 'another build with the same code in RAM');
    assert.match((await ask('crash', { id })).error, /not from the app on the chip/);
    assert.equal(await load(elf), true);
    assert.match((await ask('crash', { id })).error, /not halted in a crash/);
    assert.equal((await ask('command', { id, command: 'reg a0' })).fits, true);
    assert.equal((await ask('command', { id, command: 'reset halt' })).fits, null, 'another app can have been flashed');
    await ask('close', { id });
  } finally {
    delete process.env.STAND_IN_HASH;
  }
});

const notesOf = (core) => {
  const notes = [];
  for (let at = core.readUInt32LE(56), end = at + core.readUInt32LE(68); at < end;) {
    const [name, size] = [core.readUInt32LE(at), core.readUInt32LE(at + 4)];
    const from = at + 12 + ((name + 3) & ~3);
    notes.push({ name: core.toString('latin1', at + 12, at + 11 + name), content: core.subarray(from, from + size) });
    at = from + ((size + 3) & ~3);
  }
  return notes;
};

test('a crash is explained from the halted target, or else from what the app printed', async () => {
  const base32 = 0x40800000;
  const ram = Buffer.alloc(0x60000);
  const names = [['g_exc_frames', base32 + 0x100, 8], ['pxCurrentTCBs', base32 + 0x110, 8], ['port_uxInterruptNesting', base32 + 0x118, 8], ['g_esp_riscv_trace_snapshot', base32 + 0x200], ['g_twdt_isr', base32 + 0x130, 1]];
  const frame = 0x2000;
  ram.writeUInt32LE(0x40800dbe, frame);
  const code = Array(8).fill([0x01, 0xa0]).flat();
  Buffer.from(code).copy(ram, 0xdbc);
  const image = path.join(folder, 'ram.bin');
  const write = (crashed, task = base32 + 0x3000) => {
    ram.writeUInt32LE(crashed ? base32 + frame : 0, 0x100);
    ram.writeUInt32LE(task, 0x110);
    fs.writeFileSync(image, ram);
  };
  write(true);
  process.env.STAND_IN_CRASH = image;
  process.env.STAND_IN_LIVE = '0x42002222';
  process.env.ESP_DEBUG_LAB_PYTHON = path.join(__dirname, 'esp', 'idf-python.js');
  try {
    const { boards } = await ask('find');
    const { id } = await ask('connect', { board: boards[0].id });
    const dump = 'QUJD\nREVG';
    assert.match((await ask('crash', { id, dump })).error, /Choose the ELF file/);
    const elf = makeElf('app_main', 0x40800dbc, code, null, {}, names);
    await fetch(`${base}/api/esp/elf?id=${id}&name=app.elf`, { method: 'POST', headers: { Origin: base, 'X-Lab-Key': 'test' }, body: elf });
    // A chip that runs is not looked at.
    const { tasks, functions, ...printedDump } = await ask('crash', { id, dump });
    // Each call leads to its code, if the ELF file has it. Another value than a number is left out.
    assert.deepEqual(tasks, [{ name: '<b>main</b>', task: null, crashed: true, registers: [{ name: 'pc', value: 0x40800dbe }], frames: [{ pc: 0x40800dbe, name: 'app_main', file: 'main/main.c', line: 3, code: 0x40800dbc, at: 0x40800dbe }, { pc: 4, name: null, file: null, line: null }] },
      { name: 'IDLE', task: 0x40803100, crashed: false, registers: [], frames: [] }]);
    assert.deepEqual(functions.map((one) => [one.name, one.address, one.code.length]), [['app_main', 0x40800dbc, 8]]);
    assert.deepEqual(printedDump, { status: 200, from: 'dump', tool: 'esp-coredump', text: 'Crash: text 12\nCalled from:\n  app_main()', info: 'Tasks, <1> captured\nCore dump of 9 bytes in b64', core: Buffer.from(`ELF of ${dump}`).toString('base64'), trace: null }, 'both answers and the file come from the printed core dump');
    await ask('command', { id, command: 'halt' });
    // The dump of the app comes before the halted chip, unless it can be an older one.
    assert.equal((await ask('crash', { id, dump })).from, 'dump');
    const { core, info, tasks: [, idle], functions: [work], ...halted } = await ask('crash', { id, dump, old: true });
    assert.equal(info, `Tasks, <1> captured\nCore dump of ${Buffer.from(core, 'base64').length} bytes in elf`);
    assert.equal(Buffer.from(core, 'base64').toString('latin1', 0, 4), '\x7fELF');
    assert.deepEqual(halted, { status: 200, from: 'chip', tool: 'esp-coredump', text: 'Crash: <b>core</b> at 0x40800dbe\nCalled from:\n  app_main()', trace: 'none', left: null });
    assert.deepEqual([idle.name, work.name], ['IDLE', 'app_main']);
    // The same core dump from a file needs no session, and the chip stands in it.
    const file = async (bytes, app = elf) => ask(`dump?size=${bytes.length}&name=app.elf`, Buffer.concat([bytes, app]));
    const alone = Buffer.from(core, 'base64');
    const opened = await file(alone);
    assert.match((await ask('writer', { id, start: true, saved: 'another' })).error, /Another core dump was opened/);
    assert.deepEqual([opened.from, opened.chip, opened.text, opened.core, opened.tasks[0].frames[0].code], ['file', 'esp32c5', halted.text, core, 0x40800dbc], opened.error);
    const flash = Buffer.concat([Buffer.alloc(12), alone]);
    flash.writeUInt32LE(23 * 65536 + 0x104, 4);
    assert.match((await file(flash)).text, /^Crash: text/, 'the content of the flash goes to the tool as it is');
    assert.match((await file(Buffer.alloc(100))).error, /Xtensa chips/);
    assert.match((await ask('dump?size=100', Buffer.alloc(100))).error, /not valid/);
    // A log can have only the registers and the stack.
    const log = (said, app = elf) => ask(`dump?size=${JSON.stringify(said).length}&name=app.elf&panic`, Buffer.concat([Buffer.from(JSON.stringify(said)), app]));
    const said = { panic: `Core  0 register dump:\n${'MEPC    : 0x42000000  '.repeat(4)}\n`, reason: 'abort() was called' };
    const { from, text: calls } = await log(said);
    assert.deepEqual([from, calls], ['panic', 'Crash: abort() was called\n#0  0x42000000 in broken ()\nCore  0 register dump:']);
    assert.match((await log({ ...said, printed: 'fffffffff' })).error, /another build/);
    assert.match((await log({ ...said, reason: 1 })).error, /not valid/);
    const xtensa = Buffer.from(elf);
    xtensa.writeUInt16LE(94, 18);
    assert.match((await log(said, xtensa)).error, /not for a RISC-V chip/);
    assert.deepEqual(fs.readdirSync(folder).filter((one) => one.startsWith('esp-debug-lab-dump-')), [], 'the files are gone');
    // The other tasks go along. One waits, one runs on the second core and one has its stack elsewhere.
    assert.equal(halted.left, null);
    const [crashed, waits, runs, far] = [0x3000, 0x3100, 0x3200, 0x3300].map((at) => base32 + at);
    ram.writeUInt32LE(0x42001111, 0x4000);
    ram.writeUInt32LE(runs, 0x114);
    write(true, crashed);
    const task = (at, top) => ({ task: at, size: 100, top, stack: top - 0x100, end: top + 0x200, lost: [] });
    process.env.STAND_IN_TASKS = JSON.stringify({ tasks: [task(waits, base32 + 0x4000), task(crashed, base32 + frame), task(runs, base32 + 0x3000), task(far, 0x50000000)], total: 4, revision: 102 });
    const full = await ask('crash', { id });
    assert.equal(full.left, 1, full.error);
    // The report has only the registers of the crashed task. The others come from the core dump.
    assert.deepEqual(full.tasks[1].registers.slice(0, 2), [{ name: 'pc', value: 0x42001111 }, { name: 'ra', value: ram.readUInt32LE(0x4004) }]);
    const parts = notesOf(Buffer.from(full.core, 'base64'));
    assert.deepEqual(parts.filter((one) => one.name === 'CORE').map(({ content }) => [content.readUInt32LE(24), content.readUInt32LE(72)]), [[crashed, 0x40800dbe], [waits, 0x42001111], [runs, 0x42002222]]);
    assert.equal(parts.find((one) => one.name === 'ESP_CHIP_REV').content.readUInt32LE(0), 102);
    // An interrupt on the second core has the registers of that core, so the saved ones count.
    ram.writeUInt32LE(1, 0x11c);
    ram.writeUInt32LE(0x42003333, 0x3000);
    write(true, crashed);
    assert.equal(notesOf(Buffer.from((await ask('crash', { id })).core, 'base64'))[2].content.readUInt32LE(72), 0x42003333);
    // A hardware trace goes along if the panic handler finished it. Here the second tool fails.
    ram.write('RVTS', 0x200, 'latin1');
    for (const [at, value] of [[0x208, base32 + 0x240], [0x20c, base32 + 0x280], [0x210, base32 + 0x2a0], [0x240, base32 + 0x400], [0x244, 0x100]]) ram.writeUInt32LE(value, at);
    Buffer.from([1, 0, 32, 36, 1, 2, 32, 28]).copy(ram, 0x218);
    Buffer.from([0, 2, 2, 200, 1, 2, 0, 1, 1]).copy(ram, 0x258);
    write(true);
    assert.equal((await ask('crash', { id })).trace, 'open');
    ram[0x259] = 4;
    write(true);
    const traced = await ask('crash', { id });
    assert.deepEqual([traced.trace, traced.info], ['used', '']);
    // A step without a known writer is left out, and so is the fault itself.
    const place = { name: 'app_main', file: 'main/main.c', line: 3, code: 0x40800dbc };
    assert.deepEqual(traced.tasks[0].trail, { origin: [{ pc: 0x40800dbe, ...place, note: 'This instruction gave ra the value 0x00000004, read from 0x40801000.', at: 0x40800dbe }, { pc: 0x40800dbc, ...place, note: 'This instruction probably gave a0 its value.', at: 0x40800dbc }],
      stack: [{ pc: 0x40800dbc, ...place, at: 0x40800dbc }], last: [{ pc: 0x40800dbc, ...place, label: 'app_main() called 0x40000010', at: 0x40800dbc }, { pc: 0x40800dbe, ...place, label: 'app_main() called 0x40000020', at: 0x40800dbe }] });
    write(true, 0);
    assert.match((await ask('crash', { id })).error, /before its first task/);
    // The task watchdog leaves a flag, since its cause is 0.
    ram[0x130] = 1;
    write(true);
    assert.match((await ask('crash', { id })).text, /^Crash: Task watchdog got triggered$/m);
    ram[0x130] = 0;
    // A chip that was only halted has not crashed.
    write(false);
    assert.match((await ask('crash', { id })).error, /not halted in a crash/);
    assert.equal((await ask('crash', { id, dump })).from, 'dump');
    assert.match((await ask('crash', { id, dump: 'd3Jvbmc=' })).error, /could not explain the crash\. No analysis was made\. The ELF file does not match/);
    assert.match((await ask('crash', { id, dump: 'not base64!' })).error, /not halted in a crash/);
    // A real one can be larger than other requests.
    assert.equal((await ask('crash', { id, dump: 'QUJD\n'.repeat(400000) })).from, 'dump');
    const panic = 'Core  0 register dump:\n';
    const printed = createHash('sha256').update(elf).digest('hex').slice(0, 9);
    assert.equal((await ask('crash', { id, panic, printed })).text, '#0  0x42000000 in broken ()\nCore  0 register dump:');
    assert.match((await ask('crash', { id, panic, printed: 'fffffffff' })).error, /another app/);
    // Before the first instruction of the panic handler nothing is saved, and the CPU still has all of it.
    assert.match((await ask('handler', { id })).error, /no panic handler/);
    await fetch(`${base}/api/esp/elf?id=${id}&name=app.elf`, { method: 'POST', headers: { Origin: base, 'X-Lab-Key': 'test' }, body: makeElf('_panic_handler', 0x40800dbe, code, null, {}, names) });
    assert.equal((await ask('handler', { id })).address, 0x40800dbe);
    const caught = await ask('crash', { id });
    assert.deepEqual([caught.from, caught.text.split('\n')[0]], ['chip', 'Crash: <b>core</b> at 0x40800dbc'], caught.error);
    await ask('close', { id });
  } finally {
    for (const one of ['STAND_IN_CRASH', 'STAND_IN_TASKS', 'STAND_IN_LIVE', 'ESP_DEBUG_LAB_PYTHON']) delete process.env[one];
  }
});

test('the first use of the FPU is not the crash before a lockup', async () => {
  // Each stop has the pc, the stack pointer and the cause of both cores. The first two are from an ESP32-S31.
  const run = async (...stops) => {
    let resumed = 0;
    let chosen = null;
    const esp = { target: 'esp32s31', ask: (work) => work(), within: (one) => one, collect() {}, look: async () => ({ running: false, pc: 0x2f000100 }),
      send: async (text) => (text === 'resume' ? `0 ${++resumed}` : /^targets/.test(text) ? `0 ${chosen = Number(/(\d)\]$/.exec(text)[1])}` : `0 ${(stops[resumed] ?? stops.at(-1)).map(([pc, sp, cause]) => `${pc ? `pc ${pc}\nsp ${sp}\nmcause ${cause}` : ''};`).join('')}`) };
    const passed = await Esp.prototype.letPass.call(esp, 0x2f000100);
    return esp.state ?? { resumed, chosen, passed };
  };
  const [fpu, lockup, idle] = [['0x2f000100', '0x2f02c890', '0x38000002'], ['0x2f000100', '0x72657465', '0x38000005'], ['0x2f0056c2', '0x2f010000', '0x00000000']];
  assert.deepEqual(await run([fpu, idle], [idle, fpu], [lockup, idle]), { resumed: 2, chosen: 0, passed: true });
  assert.deepEqual(await run([fpu, lockup]), { resumed: 0, chosen: 1, passed: false }, 'the other core stands before its lockup');
  assert.equal((await run([['0x2f000100', '0x72657465', '0x38000002'], idle])).resumed, 0);
  assert.equal((await run([[], idle])).resumed, 0, 'nobody knows why the first core stopped');
  assert.equal((await run([fpu, idle])).running, true, 'a stop that was not looked at is no crash');
});

test('the heap of a halted app is read', async () => {
  const base32 = 0x40800000;
  const [list, stack] = [base32 + 0x5000, base32 + 0x8000];
  const { ram, places } = makeHeap(base32, list, [[64, true], [100, false], [32, true]], 0x60000);
  const code = Array(8).fill([0x01, 0xa0]).flat();
  Buffer.from(code).copy(ram, 0xdbc);
  const image = path.join(folder, 'heap.bin');
  ram.writeUInt32LE(places[2], 0x5100);
  // The guards of heap poisoning, and the one behind 20 bytes was overwritten.
  [[places[0], 0xabba1234], [places[0] + 4, 52], [places[0] + 60, 0xbaad5678], [places[2], 0xabba1234], [places[2] + 4, 20]].forEach(([at, value]) => ram.writeUInt32LE(value, at - base32));
  fs.writeFileSync(image, ram);
  const tasks = (more) => JSON.stringify({ tasks: [{ task: stack - 0x200, size: 100, top: stack, stack, end: stack + 0x100, name: 'main' }], total: 1, ...more });
  Object.assign(process.env, { STAND_IN_CRASH: image, STAND_IN_TASKS: tasks({ heap: null }), ESP_DEBUG_LAB_PYTHON: path.join(__dirname, 'esp', 'idf-python.js') });
  try {
    const { boards } = await ask('find');
    const { id } = await ask('connect', { board: boards[0].id });
    const send = (data) => fetch(`${base}/api/esp/elf?id=${id}&name=app.elf`, { method: 'POST', headers: { Origin: base, 'X-Lab-Key': 'test' }, body: makeElf('app_main', 0x40800dbc, code, null, {}, data) });
    assert.match((await ask('heap', { id })).error, /Add the ELF file/);
    await send([['s_other', base32 + 0x5100]]);
    assert.match((await ask('heap', { id })).error, /has no heap/);
    await send([['registered_heaps', list], ['s_name', base32 + 0x5100]]);
    assert.match((await ask('heap', { id })).error, /Halt the target first/);
    await ask('command', { id, command: 'halt' });
    assert.match((await ask('heap', { id })).error, /layout of the heap could not be read/);
    process.env.STAND_IN_TASKS = tasks({ heap: layout });
    const { heaps, address, ram: sent } = await ask('heap', { id });
    assert.deepEqual(heaps[0].blocks.map((one) => [one.address, one.size, one.owner?.name]), [[places[0], 64, undefined], [places[1], 100, undefined], [places[2], 32, 's_name']]);
    assert.deepEqual(heaps[0].blocks.map((one) => one.decoded?.type), ['8 52 s_name', undefined, '8 20 s_name']);
    assert.ok(address === base32 && Buffer.from(sent, 'base64').equals(ram));
  } finally {
    for (const one of ['STAND_IN_CRASH', 'STAND_IN_TASKS', 'ESP_DEBUG_LAB_PYTHON']) delete process.env[one];
  }
});

test('the core that hit a breakpoint is shown, and a chosen one stays', async () => {
  process.env.STAND_IN_CORE = '1';
  try {
    const { boards } = await ask('find');
    const { id } = await ask('connect', { board: boards[0].id });
    const cores = [];
    for (const command of ['halt', 'targets 0', 'reg', 'resume', 'halt']) cores.push((await ask('command', { id, command })).state.core);
    assert.deepEqual(cores, [1, 0, 0, 0, 1]);
    await ask('close', { id });
  } finally {
    delete process.env.STAND_IN_CORE;
  }
});

test('breakpoints are listed, checked and taken back', async () => {
  const report = path.join(os.tmpdir(), `esp-debug-lab-end-${process.pid}`);
  process.env.STAND_IN_END = report;
  const { boards } = await ask('find');
  const { id } = await ask('connect', { board: boards[0].id });
  assert.match((await ask('locate', { id, place: '0x40800dbe' })).error, /Halt the target first/);
  await ask('command', { id, command: 'halt' });
  assert.deepEqual(await ask('locate', { id, place: '0x40800dbe' }), { status: 200, address: 0x40800dbe, size: 2 });
  assert.match((await ask('locate', { id, place: 'app_main' })).error, /need the ELF file/);
  assert.match((await ask('locate', { id, place: '0x40800dbf' })).error, /odd address/);

  const soft = await ask('command', { id, command: 'bp 0x40800dbe 2' });
  assert.equal(soft.failed, false);
  assert.deepEqual(soft.points, { list: [{ hard: false, address: 0x40800dbe, size: 2, old: 0xa001 }], watched: 0, triggers: 2 });
  // The page compares the program with the ELF file, so it must not get the ebreak.
  assert.equal((await ask('inspect', { id })).code[0], 0xa001);
  assert.equal((await ask('locate', { id, place: '0x40800dbe' })).size, 2);

  // OpenOCD says that this one is set, but flash did not take the ebreak.
  const lost = await ask('command', { id, command: 'bp 0x42000000 2' });
  assert.equal(lost.failed, true);
  assert.match(lost.output[0].text, /did not get into memory/);
  assert.equal(lost.points.list.length, 1);
  // The lower half of ecall looks like that of a long ebreak.
  assert.equal((await ask('command', { id, command: 'bp 0x42000100 4' })).failed, true);
  assert.equal((await ask('command', { id, command: 'bp 0x40801000 4' })).failed, false);
  await ask('command', { id, command: 'rbp 0x40801000' });
  const hard = await ask('command', { id, command: 'bp 0x42000000 2 hw' });
  assert.deepEqual(hard.points.list.map((one) => one.hard), [false, true]);
  assert.equal((await ask('command', { id, command: 'help reset' })).points.list.length, 2, 'only the name of a reset is no reset');
  // The reset has taken both out of the chip. Only the one in hardware can be set again.
  const anew = await ask('command', { id, command: 'reset run' });
  assert.deepEqual([anew.state.running, anew.points.list], [true, [{ hard: true, address: 0x42000000, size: 2 }]]);
  assert.match(anew.output.map((one) => one.text).join(' '), /set 1 hardware trigger again.*removed 1 software breakpoint/);

  assert.equal((await ask('close', { id })).left, null);
  const last = fs.readFileSync(report, 'utf8');
  assert.match(last, /halt.*rbp all.*resume/s, 'a chip that runs on must have no breakpoint left');
  fs.rmSync(report);

  // If a breakpoint stays, the chip must not run into it with nobody there.
  process.env.STAND_IN_STUCK = '1';
  const again = await ask('connect', { board: (await ask('find')).boards[0].id });
  await ask('command', { id: again.id, command: 'halt' });
  const stuck = await ask('command', { id: again.id, command: 'bp 0x42000000 2' });
  assert.match(stuck.output[0].text, /It may still be there/);
  assert.match((await ask('close', { id: again.id })).left, /left halted/);
  // A search for chips ends the session too, and says the same.
  const more = await ask('connect', { board: (await ask('find')).boards[0].id });
  await ask('command', { id: more.id, command: 'halt' });
  await ask('command', { id: more.id, command: 'bp 0x42000000 2 hw' });
  assert.match((await ask('find')).left, /left halted/);
  assert.doesNotMatch(fs.readFileSync(report, 'utf8'), /resume/);
  fs.rmSync(report);
  delete process.env.STAND_IN_END;
  // The page resumes the target only after a reset that worked.
  const spoilt = await ask('connect', { board: (await ask('find')).boards[0].id });
  await ask('command', { id: spoilt.id, command: 'halt' });
  await ask('command', { id: spoilt.id, command: 'bp 0x40800dbe 2' });
  const bad = await ask('command', { id: spoilt.id, command: 'reset halt' });
  assert.equal(bad.failed, true);
  assert.match(bad.output.at(-1).text, /stays halted/);
  await ask('close', { id: spoilt.id });
  delete process.env.STAND_IN_STUCK;
});

test('a chip that halts without a command is noticed', async () => {
  process.env.STAND_IN_HALTS = '1';
  const { id } = await ask('connect', { board: (await ask('find')).boards[0].id });
  delete process.env.STAND_IN_HALTS;
  await ask('command', { id, command: 'halt' });
  assert.equal((await ask('command', { id, command: 'resume' })).state.running, true);
  let state;
  for (let left = 40; left > 0 && state?.running !== false; --left) {
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    ({ state } = await ask('state', { id }));
  }
  assert.deepEqual([state.name, state.pc], ['halted', 0x40800dbe]);
  await ask('close', { id });
});

test('a name that a program has twice is not guessed', () => {
  const symbols = [{ name: 'counter', address: 0x40801000 }, { name: 'counter', address: 0x40802000 }, { name: 'main', address: 0x42000000 }, { name: 'main', address: 0x42000000 }];
  assert.equal(addressOf(symbols, 'main'), 0x42000000);
  assert.equal(addressOf(symbols, 'nothing'), null);
  assert.throws(() => addressOf(symbols, 'counter'), /2 things.*0x40801000, 0x40802000/);
});

test('a page that is closed while it connects leaves no session', async () => {
  const start = left();
  const [{ id: board }] = (await ask('find')).boards;
  const gone = new AbortController();
  const asked = fetch(`${base}/api/esp/connect`, { method: 'POST', headers: { Origin: base, 'X-Lab-Key': 'test' }, body: JSON.stringify({ board }), signal: gone.signal }).catch(() => {});
  while (left() === start) await new Promise((resolve) => { setTimeout(resolve, 1); });
  gone.abort();
  await asked;
  const end = Date.now() + 5000;
  while (left() > start && Date.now() < end) await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(left(), start);
});

test('a new search ends the old session, and nothing is left behind', async () => {
  const start = left();
  const [board] = (await ask('find')).boards;
  const { id } = await ask('connect', { board: board.id });
  assert.equal(left(), start + 1);
  await ask('find');
  assert.match((await ask('connect', { board: board.id })).error, /out of date/, 'the list of an older search can mean another chip');
  assert.equal((await ask('state', { id })).status, 410);
  assert.equal(left(), start);
});

test('two pages that connect at once leave one session', async () => {
  const start = left();
  const [{ id: board }] = (await ask('find')).boards;
  await ask('connect', { board });
  const both = await Promise.all([ask('connect', { board }), ask('connect', { board })]);
  assert.deepEqual(both.map((one) => one.status), [200, 200]);
  assert.equal(left(), start + 1);
  const states = await Promise.all(both.map(({ id }) => ask('state', { id })));
  assert.deepEqual(states.map((one) => one.status), [410, 200]);
  await ask('close', { id: both[1].id });
  assert.equal(left(), start);
});

test('the cache counters are watched between the commands', async () => {
  const { boards } = await ask('find');
  const { id } = await ask('connect', { board: boards[0].id });
  assert.equal((await ask('state', { id })).cache, null);
  assert.equal((await ask('cache', { id, start: true, address: '0x40800000' })).cache.on, true);
  assert.match((await ask('cache', { id, start: true })).error, /watched already/);
  await new Promise((resolve) => { setTimeout(resolve, 450); });
  const first = (await ask('state', { id })).cache;
  assert.ok(first.samples.length >= 2, `${first.samples.length} samples came`);
  assert.deepEqual([first.own, first.units, first.paused], [true, [0, 1], null]);
  // A recording has only its own traffic.
  const { items } = await ask('command', { id, command: 'halt' });
  assert.ok(items.length > 0);
  assert.equal(JSON.stringify(items).includes('600c8'), false);
  await new Promise((resolve) => { setTimeout(resolve, 250); });
  assert.match((await ask('state', { id })).cache.paused, /halted/);
  await ask('command', { id, command: 'resume' });
  await new Promise((resolve) => { setTimeout(resolve, 350); });
  const have = { run: first.run, seen: first.samples.length };
  assert.equal((await ask('state', { id, have })).cache.first, have.seen);
  await ask('command', { id, command: 'halt' });
  await ask('cache', { id });
  // A start that fails leaves the last run as it is, and no look in between hears of it.
  const [refused, ...looks] = await Promise.all([ask('cache', { id, start: true }), ...Array.from({ length: 6 }, () => ask('state', { id }))]);
  assert.match(refused.error, /Press Resume first/);
  assert.ok(looks.every((one) => !one.cache?.on), 'a start that failed was told');
  const { cache } = await ask('cache', { id });
  assert.equal(cache.run, first.run);
  await ask('command', { id, command: 'resume' });
  assert.ok(cache.samples.some((one) => one.gap));
  assert.deepEqual([cache.on, cache.own, cache.problem], [false, false, null]);
  assert.equal((await ask('cache', { id, start: true })).cache.run, first.run + 1);
  assert.equal((await ask('close', { id })).left, null);
});

test('variables are watched between the commands', async () => {
  const code = Array(8).fill([0x01, 0xa0]).flat();
  const elf = makeElf('app_main', 0x40800dbc, code, 0x4080bf00, {}, [['s_work', 0x40801000], ['s_result', 0x40802000], ['s_long', 0x40803000, 8]]);
  const load = async (id, bytes) => (await fetch(`${base}/api/esp/elf?id=${id}&name=app.elf`, { method: 'POST', headers: { Origin: base, 'X-Lab-Key': 'test' }, body: bytes })).json();
  const wait = (time) => new Promise((resolve) => { setTimeout(resolve, time); });
  Object.assign(process.env, { STAND_IN_HASH: `1082179328 ${createHash('sha256').update(elf).digest('hex').slice(0, 9)}`, STAND_IN_WORDS: `${0x40801000}=0,1,4294967295 ${0x40802000}=5.` });
  try {
    const { boards } = await ask('find');
    const { id } = await ask('connect', { board: boards[0].id });
    const start = (names = ['s_work', 's_result']) => ask('variables', { id, start: true, names });
    assert.match((await start()).error, /Add the ELF file/);
    await load(id, makeElf('app_main', 0x40800dbc, code, null, {}, [['s_work', 0x40801000]]));
    assert.match((await start()).error, /does not have the hash/);
    await load(id, elf);
    assert.match((await start(['s_long'])).error, /8 bytes/);
    assert.match((await start(['app_main'])).error, /no variable/);
    assert.match((await start('s_work')).error, /one to 4/);
    // Two starts at once, and a cache monitor that wants to start in between.
    const [first, second, cache] = await Promise.all([start(), start(), ask('cache', { id, start: true })]);
    assert.deepEqual([first.variables?.on, first.variables?.samples.length], [true, 1], first.error);
    assert.match(second.error, /watched already/);
    assert.match(cache.error, /Stop Live variables first/);
    for (const [name, more] of [['trace', { start: true }], ['sample', { first: true }], ['suspect', { first: true }], ['calls', { place: 'app_main' }]]) assert.match((await ask(name, { id, ...more })).error, /Stop Live variables first/, name);
    await wait(500);
    const seen = (await ask('state', { id })).variables;
    assert.ok(seen.samples.length >= 3, `${seen.samples.length} samples came`);
    assert.deepEqual([seen.samples.slice(0, 3).map(({ values }) => values), seen.samples.some(({ gap }) => gap), seen.cut], [[[0, 5], [1, 5], [4294967295, 5]], false, false], 'a state poll made a gap');
    // A halt, the look at the registers after it and the resume are one gap.
    const { items } = await ask('command', { id, command: 'halt' });
    assert.ok(items.length > 0);
    await ask('inspect', { id });
    await wait(550);
    assert.match((await ask('state', { id })).variables.paused, /halted/);
    await ask('command', { id, command: 'resume' });
    await wait(900);
    const { variables: after } = await ask('state', { id, haveVariables: { run: seen.run, seen: seen.samples.length } });
    assert.deepEqual([after.first, after.paused, after.problem, after.samples.filter(({ gap }) => gap).length], [seen.samples.length, null, null, 1]);
    // It stops, also twice, and a start that fails keeps this run.
    for (let index = 0; index < 2; ++index) assert.deepEqual((({ on, problem }) => [on, problem])((await ask('variables', { id })).variables), [false, null]);
    await ask('command', { id, command: 'halt' });
    const [refused, ...looks] = await Promise.all([start(), ...Array.from({ length: 4 }, () => ask('state', { id }))]);
    assert.match(refused.error, /Press Resume before/);
    assert.ok(looks.every((one) => !one.variables?.on), 'a start that failed was told');
    assert.equal((await ask('state', { id })).variables.run, seen.run);
    await ask('command', { id, command: 'resume' });
    assert.equal((await ask('cache', { id, start: true })).cache.on, true);
    assert.match((await start()).error, /Stop the Cache Monitor first/);
    await ask('cache', { id });
    assert.equal((await start()).variables.run, seen.run + 1);
    // Another file ends it, and one that cannot be read does not.
    await load(id, new Uint8Array(10));
    assert.equal((await ask('state', { id })).variables.on, true);
    const log = (await ask('state', { id })).log.join(' ');
    assert.equal(/read_memory|set out/.test(log), false, log);
    await load(id, makeElf('other', 0x40800dbc, code));
    assert.match((await ask('state', { id })).variables.problem, /Another ELF file/);
    assert.equal((await ask('close', { id })).left, null);
  } finally {
    for (const name of ['STAND_IN_HASH', 'STAND_IN_WORDS']) delete process.env[name];
  }
});

test('a hardware trace is started, read and ended', async () => {
  const code = Array(8).fill([0x01, 0xa0]).flat();
  const sendElf = (id, file) => fetch(`${base}/api/esp/elf?id=${id}&name=app.elf`, { method: 'POST', headers: { Origin: base, 'X-Lab-Key': 'test' }, body: file });
  const report = path.join(folder, 'trace-end.txt');
  process.env.STAND_IN_END = report;
  process.env.ESP_DEBUG_LAB_PYTHON = path.join(__dirname, 'esp', 'idf-python.js');
  const connect = async (more = {}) => {
    Object.assign(process.env, more);
    const { boards } = await ask('find');
    const { id } = await ask('connect', { board: boards[0].id });
    for (const key of Object.keys(more)) delete process.env[key];
    return id;
  };
  try {
    let id = await connect();
    assert.match((await ask('trace', { id, start: true })).error, /Add the ELF file/);
    await sendElf(id, makeElf('app_main', 0x40800dbc, Array(8).fill([0x01, 0x00]).flat()));
    assert.match((await ask('trace', { id, start: true })).error, /not from the app on the chip/);
    await sendElf(id, makeElf('app_main', 0x40800dbc, code));

    const started = await ask('trace', { id, start: true });
    assert.match(started.command, /^esp riscv_trace start loop trace-1\.esptrace$/);
    assert.deepEqual([started.failed, started.tracing, (await ask('state', { id })).tracing], [false, true, true]);
    assert.match((await ask('trace', { id, start: true })).error, /running already/);
    assert.match((await ask('command', { id, command: 'esp riscv_trace stop' })).error, /Use the Instruction trace tab/);
    assert.match((await (await sendElf(id, makeElf('other', 0x40800dbc, code))).json()).error, /Stop the hardware trace first/);
    const { trace, command, tracing } = await ask('trace', { id });
    assert.equal(Buffer.from(trace.raw, 'base64').toString(), 'stop');
    assert.deepEqual([command, tracing], ['esp riscv_trace stop', false]);
    assert.match(trace.calls, /^# history <b>stop<\/b>\n0x40800dbe/);
    assert.match(trace.code, /^# window <b>stop/);
    // Newer versions of esp-riscv-trace count the PCs of the whole trace too.
    assert.deepEqual([trace.stats.tables[0].pcs.map((one) => one.count), trace.stats.tables[0].lines], [[600, 300, 100], undefined]);

    // A reset ends it, and the next one can be started.
    await ask('trace', { id, start: true });
    assert.equal((await ask('command', { id, command: 'reset halt' })).tracing, false);
    await ask('trace', { id, start: true });
    // The end of the session stops it first.
    fs.rmSync(report, { force: true });
    assert.equal((await ask('close', { id })).left, null);
    assert.match(fs.readFileSync(report, 'utf8'), /^trace\n.*resume/s);

    // A profile is made of short traces of a running app, without those of the stop itself.
    id = await connect();
    assert.match((await ask('sample', { id, first: true })).error, /Add the ELF file/);
    await sendElf(id, makeElf('app_main', 0x40800dbc, code));
    assert.match((await ask('profile', { id })).error, /no sample yet/);
    await ask('sample', { id, first: true });
    const second = await ask('sample', { id, first: true });
    assert.deepEqual([second.count, second.more, second.tracing], [1, true, false], 'the first drops those before it');
    assert.equal((await ask('sample', { id })).count, 2);
    const profile = await ask('profile', { id });
    assert.deepEqual([profile.count, profile.hot.total, profile.hot.lines.map((one) => one.count)], [2, 200, [140, 60]]);
    assert.deepEqual([profile.flame.profiles[0].endValue, profile.flame.profiles[0].weights], [200, [20, 140, 40]]);
    assert.match((await ask('profile', { id })).error, /no sample yet/);
    // The released tool has no JSON for the lines, and the flame graph still comes.
    process.env.STAND_IN_TEXT = '1';
    await ask('sample', { id, first: true });
    const half = await ask('profile', { id });
    assert.deepEqual([half.hot, half.flame.profiles.length], [undefined, 1]);
    assert.match(half.problem, /stats command has --json/);
    await ask('command', { id, command: 'halt' });
    const { more, count, state } = await ask('sample', { id, first: true });
    assert.deepEqual([more, count, state.running], [false, 0, false]);
    await ask('close', { id });

    // The trace of a crash goes only if that is wanted.
    id = await connect({ STAND_IN_PANIC: '1', STAND_IN_UNSTOPPED: '1' });
    await sendElf(id, makeElf('app_main', 0x40800dbc, code));
    assert.deepEqual(await ask('trace', { id, start: true }), { status: 200, crashed: true });
    const kept = await ask('sample', { id, first: true });
    assert.deepEqual([kept.crashed, kept.count, kept.tracing], [true, 0, false], 'a profile replaces the trace of a crash');
    const sampled = await ask('sample', { id, first: true, sure: true });
    assert.deepEqual([sampled.problem, sampled.tracing, sampled.more], ['RISC-V trace stop failed', true, false]);
    await ask('command', { id, command: 'reset run' });
    assert.equal((await ask('trace', { id, start: true, sure: true })).tracing, true);
    await ask('command', { id, command: 'bp 0x40800dbe 2' });
    // OpenOCD still has it after a stop that failed, and the end says so.
    const stuck = await ask('trace', { id });
    assert.deepEqual([stuck.failed, stuck.tracing, stuck.trace], [true, true, undefined]);
    fs.rmSync(report, { force: true });
    assert.match((await ask('close', { id })).left, /could not stop the hardware trace/);
    assert.match(fs.readFileSync(report, 'utf8'), /rbp all/, 'the breakpoints stay');

    // An app that starts the trace itself is only read.
    id = await connect({ STAND_IN_AUTOSTART: '1' });
    await sendElf(id, makeElf('app_main', 0x40800dbc, code));
    const refused = await ask('trace', { id, start: true });
    assert.deepEqual([refused.failed, refused.tracing], [true, false]);
    const older = (await ask('trace', { id })).trace;
    assert.deepEqual([/<b>dump/.test(older.calls), older.stats], [true, undefined], 'an older one still reads the trace');
    process.env.STAND_IN_OLD = '1';
    const unread = (await ask('trace', { id })).trace;
    assert.match(unread.problem, /needs esp-riscv-trace 0\.4\.0/);
    assert.equal(Buffer.from(unread.raw, 'base64').toString(), 'dump', 'the trace itself is lost');
    await ask('close', { id });
  } finally {
    for (const key of ['STAND_IN_END', 'STAND_IN_OLD', 'STAND_IN_TEXT', 'ESP_DEBUG_LAB_PYTHON']) delete process.env[key];
  }
});

test('the function with the cache misses is found and counted', async () => {
  const code = Array(8).fill([0x01, 0xa0]).flat();
  process.env.ESP_DEBUG_LAB_PYTHON = path.join(__dirname, 'esp', 'idf-python.js');
  process.env.STAND_IN_SEARCH = '1';
  const connect = async (more = {}, elf = true) => {
    Object.assign(process.env, more);
    const { boards } = await ask('find');
    const { id } = await ask('connect', { board: boards[0].id });
    for (const key of Object.keys(more)) delete process.env[key];
    if (elf) await fetch(`${base}/api/esp/elf?id=${id}&name=app.elf`, { method: 'POST', headers: { Origin: base, 'X-Lab-Key': 'test' }, body: makeElf('app_main', 0x40800dbc, code, null, { counter: 0x40810000, _interrupt_handler: 0x40810004 }) });
    return id;
  };
  try {
    let id = await connect({}, false);
    assert.match((await ask('suspect', { id, first: true })).error, /Add the ELF file/);
    assert.match((await ask('calls', { id, place: 'app_main' })).error, /Add the ELF file/);
    id = await connect();
    assert.match((await ask('suspects', { id })).error, /no sample yet/);
    for (let index = 0; index < 8; ++index) {
      const one = await ask('suspect', { id, first: index === 0 });
      assert.deepEqual([one.error, one.count, one.more, one.tracing, one.problem], [undefined, index + 1, true, false, undefined]);
    }
    const { count, fills, list } = await ask('suspects', { id });
    // The interrupt was there too, but it is no function that can be counted.
    assert.deepEqual([count, fills, list.map((one) => [one.name, one.address])], [8, 4 * 2010, [['app_main', 0x40800dbc]]]);
    assert.ok(list[0].score > 0.9);
    const { calls, fills: lines, reads, why, points, state } = await ask('calls', { id, place: 'app_main' });
    assert.deepEqual([calls, lines, reads.middle, why, points.list, state.running], [10, { middle: 2501, least: 2500, most: 2502 }, 2600, null, [], true]);
    assert.match((await ask('calls', { id, place: 'nothing' })).error, /has no function nothing/);
    assert.match((await ask('calls', { id, place: '_interrupt_handler' })).error, /entered by an interrupt/);
    assert.match((await ask('calls', { id, place: 'counter' })).error, /counter is no function/);
    assert.equal((await ask('source', { id, address: 0x40800dbc })).where.name, 'app_main');
    assert.match((await ask('source', { id, address: 4 })).error, /no code there/);

    // It needs the counters and the hardware triggers for itself.
    await ask('cache', { id, start: true });
    assert.match((await ask('suspect', { id, first: true })).error, /Stop the Cache Monitor first/);
    await ask('cache', { id });
    await ask('command', { id, command: 'halt' });
    assert.match((await ask('calls', { id, place: 'app_main' })).error, /The target is halted/);
    await ask('command', { id, command: 'bp 0x42000000 2 hw' });
    await ask('command', { id, command: 'resume' });
    for (const name of ['suspect', 'calls']) assert.match((await ask(name, { id, first: true, place: 'app_main' })).error, /Remove your breakpoints/);
    assert.equal((await ask('state', { id })).tracing, false, 'the trace of a sample that failed goes on');

    // An app that crashes in the middle is left as it is, and a function can be one that nobody calls.
    id = await connect({ STAND_IN_CRASHES: '1' });
    const crashed = await ask('suspect', { id, first: true });
    assert.deepEqual([crashed.count, crashed.more, crashed.state.running], [0, false, false]);
    id = await connect({ STAND_IN_UNTRACED: '1' });
    assert.match((await ask('suspect', { id, first: true })).error, /no trace component.*CONFIG_ESP_RISCV_TRACE_ENABLE/);
    assert.equal((await ask('calls', { id, place: 'app_main' })).calls, 10);
    id = await connect({ STAND_IN_LOCKED: '1' });
    assert.match((await ask('suspect', { id, first: true })).error, /started without the debugger.*Reset and run/);
    assert.match((await ask('trace', { id, start: true })).problem, /started without the debugger.*Reset and run/);
    id = await connect({ STAND_IN_QUIET: '1' });
    const unused = await ask('calls', { id, place: 'app_main' });
    assert.deepEqual([unused.calls, unused.why, unused.fills], [0, 'quiet', undefined]);
    // OpenOCD calls it an error that nobody came to the breakpoint, which is not one here.
    const { log } = await ask('state', { id });
    assert.deepEqual(log.filter((one) => /^Error/.test(one)), ['Error: something else']);
    await ask('close', { id });
    // Other chips are not searched.
    id = await connect({ STAND_IN_TARGET: 'esp32c6' });
    assert.match((await ask('suspect', { id, first: true })).error, /ESP32-C5 only/);
    await ask('close', { id });
  } finally {
    delete process.env.STAND_IN_SEARCH;
    delete process.env.ESP_DEBUG_LAB_PYTHON;
  }
});
