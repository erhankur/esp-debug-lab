// Drives the ESP debug page in the installed Chrome. It talks to a stand-in that replays
// recordings, or to a real chip on the USB port if ESP_LIVE is set. Run with
// `node tests/browser-esp.js [folder for screenshots]`.
'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const drive = require('./chrome.js');
const place = require('./esp/place.js');
const makeElf = require('./esp/elf.js');
const { createServer } = require('../server/server.js');

// A named pipe stands for the serial port, and what is written into it is what an app prints.
const port = path.join(drive.profile, 'cu.usbtest');
execFileSync('mkfifo', [port]);
const app = fs.openSync(port, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
const server = createServer(process.env.ESP_LIVE ? { key: 'test' } : { key: 'test', place: place(path.join(drive.profile, 'esp')), serial: { folder: drive.profile, prepare: async () => {} } });

drive(server, 'ESP debug', async ({ send, run, press, size, visit, until, shoot }) => {
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const text = (id) => run(`document.getElementById('${id}').textContent`);
  const click = (selector) => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const free = (what) => until('document.body.dataset.busy === undefined', `${what} did not end`);
  const command = async (name) => {
    await click(`[data-do="${name}"]`);
    await free(name);
    assert.equal(await text('problem'), '');
  };
  const giveElf = (elf) => run(`(() => { const given = new DataTransfer(); given.items.add(new File([new Uint8Array(${JSON.stringify([...elf])})], 'app.elf')); const file = document.getElementById('file'); file.files = given.files; file.dispatchEvent(new Event('change')); })()`);
  await size(1440);
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await visit(`http://127.0.0.1:${server.address().port}/`);
  // The start page has few words. The rest is in the help.
  await shoot('start', false);
  await click('#help > summary');
  await click('#help details:nth-child(2) > summary');
  assert.match(await run('document.querySelector("#help").innerText'), /disables the watchdogs/);
  for (const width of [1440, 760, 390]) {
    await size(width);
    assert.equal(await run('(({ left, right }) => left >= 0 && right <= innerWidth)(document.querySelector("#help > .sheet").getBoundingClientRect()) && document.documentElement.scrollWidth <= innerWidth'), true, `the start page is cut off at ${width}`);
    assert.equal(await run('((one, other) => one.right <= other.left || one.bottom <= other.top)(...["#start h1", "#begin"].map((name) => document.querySelector(name).getBoundingClientRect()))'), true, `the headline is covered at ${width}`);
    await shoot(`start-help-${width}`, false);
  }
  await run('document.getElementById("help").open = false');
  await shoot('start-phone', false);
  await size(1440);
  await click('#find');
  await free('the search without the key');
  assert.match(await text('problem'), /Open the link/);
  assert.equal(await run('document.getElementById("find-note").nextElementSibling.id'), 'problem', 'the error is far from its button');
  // Only the part after # changes, so the page is not loaded again.
  await run('void (location.hash = "#key=test")');
  await until('location.hash === ""', 'the key stays in the address');
  assert.equal(await run('document.querySelector("header > b").textContent'), 'ESP Debug Lab');
  await click('#find');
  await free('the search');
  await shoot('start-boards', false);
  await shoot('esp-start', false);
  if (!process.env.ESP_LIVE) {
    // OpenOCD ends before there is a session, and the page says what that can mean.
    process.env.STAND_IN_BROKEN = '1';
    await click('[data-board]');
    await free('the failed connection');
    delete process.env.STAND_IN_BROKEN;
    assert.match(await text('problem'), /OpenOCD has ended/);
    await until('/does not answer on the JTAG wires/.test(document.getElementById("reasons").textContent)', 'the failure was not explained');
    await shoot('esp-explained-start', false);
  }
  await click('[data-board]');
  await free('the connection');
  assert.equal(await text('problem'), '');
  assert.equal(await text('reasons'), '');
  assert.equal(await text('status'), 'Running');
  assert.equal(await run('document.querySelector("[data-do=step]").disabled'), true);
  assert.equal(await text('name'), 'ESP32-C5');
  assert.match(await text('history'), /connect/);
  assert.match(await text('tree'), /look for the chips on the wire.*check hart features/s);
  await shoot('esp-connect', false);
  // The console is as wide as the traffic above it, and the details go down beside both.
  const box = (query) => run(`(({ left, right, top, bottom }) => ({ left, right, top, bottom }))(document.querySelector('${query}').getBoundingClientRect())`);
  const [traffic, beside, below] = [await box('.traffic'), await box('.more'), await box('#console')];
  assert.deepEqual([below.left, below.right, beside.top, beside.bottom], [traffic.left, traffic.right, traffic.top, below.bottom]);
  await command('halt');
  assert.match(await text('happened'), /^Last command halt\s*$/);
  // A command leaves the reader in the tab that is open.
  const looked = () => run('(({ dataset }) => (dataset.tab === "jtag" ? document.querySelector("[data-jtag][aria-pressed=true]").dataset.jtag : dataset.tab))(document.querySelector("[role=tab][aria-selected=true]"))');
  for (const tab of ['code', 'signals', 'cost']) {
    await click(tab === 'code' ? '#tab-code' : `#jtag-${tab}`);
    await command('step');
    assert.equal(await looked(), tab);
  }
  // The JTAG tab shows its last view again, and the views of JTAG, Trace and Cache sit in the same kind of bar.
  await click('#tab-code');
  await click('#tab-jtag');
  assert.equal(await looked(), 'cost');
  assert.equal(await run('[...document.querySelectorAll("[role=tab]")].filter((one) => !one.hidden).map((one) => one.textContent.trim()).join()'), 'JTAG,Code,Memory,Instruction trace,Cache monitor,Crash analysis');
  assert.equal(await run('["jtag", "trace", "cache"].every((id) => document.querySelector(`#${id} > .bar.views > .set, #${id} > .head > .bar.views > .set`))'), true);
  assert.doesNotMatch(await text('history'), /this page/);
  // The keys for commands work from a tab too.
  const steps = await run('document.querySelectorAll("#history button").length');
  await run('document.getElementById("jtag-cost").focus()');
  await press('s');
  await free('the step by key');
  assert.equal(await run('document.querySelectorAll("#history button").length'), steps + 1);
  assert.deepEqual([await text('status'), /^Halted at 0x/.test(await run('document.getElementById("status").title'))], ['Halted', true]);
  assert.equal(await text('close'), 'End and resume');
  assert.match(await text('cost'), /[\d.]+ ms in total\. Watchdog disable [\d.]+ ms \(\d+%\)/);
  await shoot('esp-step', false);
  // Every group and every transfer leads to its bytes.
  await click('#tree .leaf.step.watchdogs');
  assert.match(await text('detail'), /It took .* with \d+ round trips/);
  assert.equal(await run('/OK|Purpose/.test(document.querySelector(".transfers").textContent)'), false, 'the text log has no result and no purpose');
  assert.match(await text('detail'), /Program buffer.*progbuf0sw s1,0\(s0\).*progbuf1addi s0,s0,4.*impebreak.*It ran to its end/s);
  await shoot('esp-group', false);
  await click('#tree .leaf.access');
  assert.match(await text('detail'), /Host request.*Target response/s);
  assert.match(await run('document.querySelector("#tree .leaf.access").textContent'), /write progbuf0 = sw s1,0\(s0\) 0x00942023/);
  assert.match(await text('detail'), /Write progbuf0.*0x[0-9a-f]{8} (sw|lw|addi|fence|csr)[^ ]* /s, 'the instruction stands beside the word');
  await shoot('esp-access', false);
  await click('#jtag-signals');
  assert.match(await text('signals'), /sends write progbuf0.*TDI.*TDO.*the time of each clock is not recorded/s);
  await shoot('esp-signals', false);
  await click('#jtag-detail');
  await click('#detail [data-entry]');
  assert.match(await text('detail'), /A transfer to the adapter.*two commands for the adapter.*JTAG clock/s);
  // The list opened down to the transfer, and the access that it carries is marked too.
  assert.equal(await run('document.querySelector("#tree .leaf.chosen").classList.contains("usb")'), true);
  assert.ok(await run('document.querySelectorAll("#tree .leaf.access.near").length > 0'));
  await shoot('esp-usb', false);
  await run('document.getElementById("lanes").focus()');
  await press('ArrowRight');
  assert.match(await text('detail'), /An answer from the adapter/);
  for (let times = 0; times < 5; ++times) await press('+');
  await shoot('esp-zoom', false);
  await press('0');
  // Two recordings of one command side by side.
  await run('const other = document.getElementById("compare"); other.value = [...other.options].find((one) => /step/.test(one.textContent)).value; other.dispatchEvent(new Event("change"))');
  assert.equal(await run('document.getElementById("beside").hidden'), false);
  assert.match(await text('beside'), /^Only the run on the (left|right) did this step.*not by time/s);
  await shoot('esp-compare', false);
  const level = async (value) => {
    await click(`#level [data-level="${value}"]`);
    await free('the debug level');
    assert.equal(await run('document.querySelector("#said .call:last-child .sent").textContent'), `debug_level ${value}`);
  };
  await level(4);
  await command('step');
  assert.equal(await run('document.querySelector("#level [aria-pressed=true]").dataset.level'), '4', 'the level does not last');
  // An error is counted until its console is opened.
  assert.equal(await text('errors'), '');
  await run('document.getElementById("line").value = "echo trouble"; document.getElementById("send").requestSubmit()');
  await free('the error');
  assert.equal(await text('errors'), '1');
  await shoot('esp-errors', false);
  if (!process.env.ESP_LIVE) {
    await click('[data-view=uart]');
    await until('document.getElementById("uart-port").value === "cu.usbtest"', 'the port is not listed');
    await click('#uart-listen');
    await until('document.getElementById("uart-state").textContent === "usbtest, 115200"', 'nobody listens');
    fs.writeSync(app, '\x1b[0;31mE (31) app: <b>broken</b>\x1b[0m\r\nW (32) app: half');
    await until('document.querySelector("#uart-lines .warning")?.textContent === "W (32) app: half"', 'the text did not come');
    assert.equal(await run('document.querySelector("#uart-lines .error").textContent'), 'E (31) app: <b>broken</b>');
    fs.writeSync(app, ' a line\nI (33) app: next\n');
    await until('/half a line\\n.*next/.test(document.getElementById("uart-lines").textContent)', 'the rest of the line did not come');
    assert.ok(await run('document.getElementById("uart-lines").getClientRects().length > 0 && document.getElementById("send").getClientRects().length === 0'));
    await shoot('uart-session', false);
    // Only what the app prints stands there, and not the debug commands.
    await command('step');
    fs.writeSync(app, 'I (34) app: after\n');
    await until('/next.*after/s.test(document.getElementById("uart-lines").textContent)', 'the next line did not come');
    assert.doesNotMatch(await text('uart-lines'), /step/);
    // The pipe gives back what the page sends.
    await run('document.getElementById("say-line").value = "hello app"; document.getElementById("say").requestSubmit()');
    await until('/hello app/.test(document.getElementById("uart-lines").textContent) && document.getElementById("say-line").value === ""', 'the line was not sent');
    assert.equal(await run('document.getElementById("uart-crash").hidden'), true);
    fs.writeSync(app, "Guru Meditation Error: Core  0 panic'ed (Store access fault).\n================= CORE DUMP START =================\nQUJD\n================= CORE DUMP END =================\n");
    await until('!document.getElementById("uart-crash").hidden', 'the crash is not seen');
    await shoot('uart-crash', false);
    assert.ok(await run('document.querySelector("#uart .line").offsetHeight < 50'), 'the buttons take two rows');
    await click('#uart-crash');
    await free('the crash without a file');
    assert.match(await run('document.querySelector("#crash-how.bad").textContent'), /Add the matching application ELF/);
    assert.ok(await run('document.getElementById("crash-elf").getClientRects().length > 0'));
    assert.deepEqual(await run('[document.getElementById("uart").hidden, document.querySelector("[data-tab][aria-selected=true]").dataset.tab]'), [false, 'crash'], 'the crash is not explained beside the UART console');
    await shoot('crash-no-elf', false);
    await click('#tab-jtag');
    // A line without an end is cut into pieces, so that it cannot grow for ever.
    fs.writeSync(app, 'y'.repeat(2500));
    await until('[...document.querySelectorAll("#uart-lines span")].slice(-3).map((one) => one.textContent.length).join() === "1000,1000,500"', 'the long line was not cut');
    assert.equal(await run('document.getElementById("said").getClientRects().length'), 0, 'two consoles stand there at once');
    await click('#uart-listen');
    await until('document.getElementById("uart-listen").textContent === "Open port"', 'the port stays open');
    await click('[data-view=said]');
  }
  await click('[data-view=log]');
  assert.equal(await text('errors'), '');
  assert.equal(await run('document.querySelector("#log .error").textContent + document.querySelector("#log .warning").textContent'), 'Error: troubleWarn : <b>nearly</b>');
  await shoot('esp-errors-log', false);
  await click('[data-view=said]');
  await run('[...document.querySelectorAll("#history button")].findLast((one) => /step/.test(one.textContent)).click()');
  // The log of OpenOCD stands apart from the commands and their answers.
  assert.doesNotMatch(await text('said'), /handle_step_command/);
  await click('[data-view=log]');
  assert.match(await text('log'), /handle_step_command/);
  assert.equal(await run('document.getElementById("said").offsetHeight'), 0);
  await shoot('esp-openocd-log', false);
  await click('[data-view=said]');
  assert.match(await text('said'), /debug_level 4/);
  assert.equal(await run('document.getElementById("log").offsetHeight'), 0);
  assert.match(await text('cost'), /much slower/);
  // The list draws only the rows in sight.
  await run('document.getElementById("tree").scrollTop = 200');
  await until('document.querySelector("#tree .leaf.step.watchdogs") !== null', 'the list did not scroll');
  await click('#tree .leaf.step.watchdogs');
  assert.match(await text('detail'), /OpenOCD log/);
  await shoot('esp-log', false);
  await click('#tab-code');
  // Source lines stand above their instructions, those of a header with its name.
  const listing = await run(`(() => {
    const box = document.createElement('div');
    const at = (address, file, line) => ({ address, text: 'nop', file, line });
    box.innerHTML = DebugHart.code({ name: 'main', code: [at(16, '/a.c', 1), at(18, '/b.h', 2), at(20, '/a.c', 3), at(22, '/a.c', 3)],
      sources: [{ file: '/a.c', name: 'a.c', text: 'one();\\n// two\\nthree();' }, { file: '/b.h', name: 'b.h', text: 'x\\ninlined();' }] }, 22);
    return [...box.querySelectorAll('.row')].map((one) => one.className.replace('row ', '') + ' ' + one.textContent);
  })()`);
  assert.deepEqual(listing, ['source 1one();', 'code 10nop', 'source 2inlined(); b.h', 'code 12nop', 'source 2// two', 'source here 3three();', 'code 14nop', 'code now 16nop']);
  assert.match(await text('chip'), /mstatus.*s0\/fp/s);
  // The console has what the buttons sent, and leads to the traffic of each.
  const typed = async (command) => {
    await run(`document.getElementById("line").value = ${JSON.stringify(command)}; document.getElementById("send").requestSubmit()`);
    await until('document.body.dataset.busy !== undefined || document.getElementById("line").value === ""', 'the command did not go out');
    await free(command);
  };
  assert.match(await text('said'), /connect.*halt.*step/s);
  await run('[...document.querySelectorAll("#said .sent")].find((one) => one.textContent === "halt").click()');
  assert.match(await run('document.querySelector("#history [aria-pressed=true]").textContent'), /halt/);
  await typed('targets');
  assert.match(await run('document.querySelector("#said .call:last-child").textContent'), /esp32c5/);
  await run('document.getElementById("line").focus()');
  await press('ArrowUp');
  assert.equal(await run('document.getElementById("line").value'), 'targets');
  await press('ArrowDown');
  assert.equal(await run('document.getElementById("line").value'), '');
  await run('document.getElementById("search").value = "targets"; document.getElementById("search").dispatchEvent(new Event("input"))');
  assert.equal(await run('document.querySelectorAll("#said .call:not([hidden])").length'), 1);
  await run('document.getElementById("search").value = ""; document.getElementById("search").dispatchEvent(new Event("input"))');
  // Only its edge changes the height of the console, not what it shows.
  const tall = await run('document.getElementById("console").offsetHeight');
  const heights = await run(`(() => {
    const [box, search, hint] = ["console", "search", "hint"].map((id) => document.getElementById(id));
    const found = ["log", "uart", "said"].map((name) => { document.querySelector('[data-view=' + name + ']').click(); return box.offsetHeight; });
    for (const text of ["no such text", ""]) { search.value = text; search.dispatchEvent(new Event("input")); found.push(box.offsetHeight); }
    hint.textContent = "a hint"; found.push(box.offsetHeight); hint.textContent = "";
    return found;
  })()`);
  assert.deepEqual(heights, heights.map(() => tall));
  await run('document.getElementById("edge").focus()');
  await press('ArrowUp');
  assert.equal(await run('document.getElementById("console").offsetHeight'), tall + 20);
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await shoot('esp-registers', false);
  await run('document.getElementById("line").value = "flash erase_address 0x3f0000 0x1000"; document.getElementById("send").requestSubmit()');
  await until('/again to confirm/.test(document.getElementById("problem").textContent)', 'a write to flash was not asked for twice');
  // Braces do not hide such a command.
  await free('the first question');
  await run('document.getElementById("line").value = "flash {erase_address} 0x3f0000 0x1000"; document.getElementById("send").requestSubmit()');
  await until('/\\{erase_address\\}.*again to confirm/.test(document.getElementById("problem").textContent)', 'braces hid a write to flash');
  await run('document.getElementById("line").value = "flash erase_address 0x3f0000 0x1000"');
  assert.ok(await run('document.querySelectorAll("#every option").length > 10 && [...document.querySelectorAll("#fill option")].some((one) => one.value === "flash probe 0")'), 'the commands are not offered');
  if (!process.env.ESP_LIVE) {
    // The page leads from a failed command to the step that was the reason.
    const chosen = await run('document.querySelector("[role=tab][aria-selected=true]").id');
    await run('document.getElementById("line").value = "mdw 0x0"; document.getElementById("send").requestSubmit()');
    await free('the failed read');
    assert.equal(await text('next'), 'Why mdw 0x0 read memory 0x00000000 The target answered with an exception. It cannot read this address now.');
    assert.equal(await run('document.querySelector("[role=tab][aria-selected=true]").id'), chosen);
    assert.deepEqual(await run('[[...document.querySelectorAll("#tree .look")].length, [...document.querySelectorAll("#tree .tried")].length]'), [1, 1]);
    // The words are about the chosen command, so they come back with it.
    await click('#history button');
    assert.doesNotMatch(await text('next'), /Why/);
    await click('#history button:last-of-type');
    await click('#next [data-step]');
    assert.match(await run('document.querySelector("#tree .chosen").textContent'), /read memory 0x00000000.*primary suspect/);
    // The rows of the step say where the error was read and cleared, and Details leads there.
    const proof = 'document.querySelector("#detail [data-item].to-step")';
    assert.equal(await run(`${proof}.closest("p").textContent`), 'The target answered with an exception. It cannot read this address now. Seen in abstractcs = 0x02000301, cmderr 3.');
    await run(`${proof}.click()`);
    assert.match(await run('document.querySelector("#tree .chosen").textContent'), /read abstractcs0x02000301 cmderr 3, exception$/);
    assert.equal(await run('document.querySelector("#tree .chosen .failed").textContent'), 'cmderr 3, exception');
    assert.match(await run('document.getElementById("tree").textContent'), /write abstractcs = 0x00000700 clear the error.*accepted/);
    for (const width of [1440, 1200, 760, 390]) {
      await size(width);
      await run('document.querySelector("#tree .chosen").scrollIntoView({ block: "center" })');
      assert.deepEqual(await run('[...document.querySelectorAll("#tree .marked > :not(.when)")].filter((one) => one.scrollWidth > one.clientWidth).map((one) => one.textContent)'), [], `the words are cut off at ${width}`);
      await shoot(`esp-failure-${width}`, false);
    }
    await size(1440);
    // A good read and a bad one differ in the step that failed.
    await run('document.getElementById("line").value = "mdw 0x4"; document.getElementById("send").requestSubmit()');
    await free('the good read');
    await run('const good = document.getElementById("compare"); good.value = [...good.options].find((one) => /mdw 0x0/.test(one.textContent)).value; good.dispatchEvent(new Event("change"))');
    assert.match(await text('beside'), /^Both did this kind of step, but not at the same place/);
    assert.match(await run('document.querySelector("#beside .first").textContent'), /read memory 0x00000004.*read memory 0x00000000 exception/);
    assert.match(await run('document.querySelector("#beside details").textContent'), /^1 equal step/);
    await shoot('esp-beside', false);
    await click('#beside .first [data-step]');
    assert.deepEqual([await run('document.getElementById("beside").hidden'), await run('/0x00000004/.test(document.querySelector("#tree .chosen").textContent)')], [false, true]);
    // Without a second recording the tab stays until somebody leaves it.
    await run('[...document.querySelectorAll("#history [data-show]")].find((one) => /mdw 0x0/.test(one.textContent)).click()');
    assert.match(await text('beside'), /^Choose a recording/);
    await click('#jtag-detail');
    assert.equal(await run('document.getElementById("jtag-beside").hidden'), true);
    // A program whose code the page can show, with the pc on its second instruction.
    const elf = makeElf('app_main', 0x40800dbc, Array(4).fill([0x01, 0xa0]).flat());
    await giveElf(elf);
    await until('document.querySelector("#listing .now") !== null', 'the code was not shown');
    await free('the ELF file');
    assert.equal(await run('document.querySelector("[role=tab][aria-selected=true]").dataset.tab'), 'jtag', 'a new ELF file moved the reader to another tab');
    await click('#tab-code');
    assert.equal(await text('fit'), 'RAM code matches');
    await shoot('esp-elf', false);
    process.env.ESP_DEBUG_LAB_PYTHON = path.join(__dirname, 'esp', 'idf-python.js');
    await click('#tab-crash');
    await click('#crash-now');
    await free('the crash');
    assert.equal(await text('problem'), '');
    assert.match(await text('crash-found'), /text 8.*From the core dump in the UART console, by esp-coredump.*app_main\(\)/s);
    // The registers and the tasks are there for who wants them.
    await run('document.querySelector("#crash-found details details summary").click()');
    assert.match(await text('crash-found'), /Tasks, <1> captured/);
    await shoot('crash', false);
    // The core dump of this answer can be saved.
    await run('window.core = null; window.oldClick = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { const { download } = this; fetch(this.href).then((one) => one.text()).then((text) => { window.core = `${download} ${text}`; }); }');
    await click('#crash [data-core]');
    await until('window.core', 'no core dump was saved');
    await run('document.querySelector("#crash [data-core]").scrollIntoView({ block: "center" })');
    await shoot('crash-core', false);
    assert.match(await run('window.core'), /^esp32-c5-coredump-uart\.elf ELF of [A-Za-z0-9+/]/);
    await run('HTMLAnchorElement.prototype.click = window.oldClick');
    // The old answer goes at once, and what went wrong stands beside the button.
    process.env.ESP_DEBUG_LAB_PYTHON = '/nothing';
    await click('#crash-now');
    assert.equal(await text('crash-found'), '');
    await free('the crash without the tool');
    assert.deepEqual([await text('crash-found'), await run('document.querySelector("#crash-how.bad").textContent')], ['', 'The Python of ESP-IDF could not be started.']);
    process.env.ESP_DEBUG_LAB_PYTHON = path.join(__dirname, 'esp', 'idf-python.js');
    await click('#crash-now');
    await free('the crash again');
    assert.equal(await run('document.querySelector("#crash-how.bad")'), null);
    // A hardware trace is started and read in its own tab, which says that it runs.
    const open = () => run('document.querySelector("[data-tab][aria-selected=true]").dataset.tab');
    const beside = await open();
    await click('#tab-trace');
    assert.deepEqual(await run('["start", "stop", "read"].map((one) => document.getElementById(`trace-${one}`).disabled)'), [false, true, false]);
    await click('#trace-start');
    await free('the start of the trace');
    assert.deepEqual([await text('trace-on'), await run('document.getElementById("trace-start").disabled')], ['on', true]);
    assert.match(await text('trace-said'), /The trace runs.*press Resume first/);
    await shoot('trace-on', false);
    await click('#trace-stop');
    await free('the end of the trace');
    assert.deepEqual([await text('trace-on'), await text('trace-said'), await open()], ['', 'Done.', 'trace']);
    assert.match(await text('trace-text'), /history <b>stop<\/b>/);
    assert.match(await text('trace-about'), /belong to the halt itself/);
    await click('[data-trace=code]');
    assert.match(await text('trace-text'), /window <b>stop/);
    // The statistics count the whole trace, or the instructions shown, and a PC leads to where it ran last.
    await click('[data-trace=stats]');
    assert.match(await text('trace-stats'), /Core 0: 1,000 instructions at 3 PCs, the whole captured trace\. 600 branch outcomes, 67% taken\./);
    assert.match(await text('trace-stats'), /0x40800dc0c\.bnez<b>work<\/b>not known60060\.0%40020067%/);
    assert.deepEqual(await run('[document.querySelector("#trace-stats b, #trace-stats i, #trace-stats img"), document.getElementById("trace-save").hidden, document.getElementById("trace-text").hidden]'), [null, true, true], 'markup of the ELF is only text');
    await click('#trace-stats [data-stats=kind]');
    assert.match(await text('trace-stats'), /Branch60060\.0%Arithmetic and logic30030\.0%Not known10010\.0%.*<img src=x>100/);
    await click('#trace-stats [data-stats=window]');
    assert.match(await text('trace-stats'), /Window 1: 6 instructions at 3 PCs, up to the end of the trace\. 3 branch outcomes, 67% taken\. 994 earlier instructions of the trace are not counted here\.1 gap marker\./);
    assert.deepEqual(await run('[...document.querySelectorAll("#trace-stats tbody tr")].map((one) => one.textContent)'), ['0x40800dc0<b>work</b>i>.c:7350.0%2167%', '0x40800dbeapp_mainmain.c:3 long long long long long long long long long long long long long long long long long long long long long long long long long long long long long long long long long long long long long long long long233.3%–––', '0x40800dc4Unknownnot known116.7%–––']);
    await shoot('trace-stats', false);
    await run('document.querySelector("#trace-stats button.pc").focus()');
    await press('Enter');
    assert.deepEqual(await run('[document.querySelector("[data-trace=code]").getAttribute("aria-pressed"), document.getElementById("trace-at").textContent, document.getElementById("trace-text").innerHTML.split("\\n").findIndex((one) => one.includes("trace-at")), document.activeElement.id]'),
      ['true', '0x40800dc0  <b>work</b>()  /app/<i>main</i>.c:7  # branch=taken', 7, 'trace-text'], 'the PC points at its last line');
    await click('[data-trace=stats]');
    assert.equal(await run('document.querySelector("#trace-stats [data-stats=window]").getAttribute("aria-pressed")'), 'true', 'the statistics forgot what they showed');
    await click('[data-trace=code]');
    assert.equal(await run('document.getElementById("trace-at")'), null, 'the mark stays');
    await shoot('trace', false);
    // A profile needs a running app. It can be stopped early.
    await click('#trace-profile');
    await free('a profile of a halted target');
    assert.match(await text('trace-said'), /The target is halted. Press Resume/);
    await click('[data-do=resume]');
    await free('the chip to run');
    await click('#trace-profile');
    await until('/sample [3-9] of 20/.test(document.getElementById("trace-said").textContent)', 'no samples were taken');
    await click('#trace-cancel');
    await free('the profile');
    assert.equal(await text('trace-said'), 'Done.');
    assert.match(await run('document.querySelector("#said .call:last-child").textContent'), /took \d+ samples for a profile/);
    assert.match(await text('trace-profiled'), /70\.0%.*<b>work<\/b>main\.c:7/s);
    await shoot('profile-lines', false);
    await click('[data-trace=flame]');
    assert.deepEqual(await run('[...document.querySelectorAll(".flame button")].map((one) => one.textContent)'), ['all', 'app_main', '<b>work</b>', 'rest']);
    await shoot('profile-flame', false);
    // A deep one has more bars than one call can take.
    assert.equal(await run('(() => { const place = document.createElement("div"); const depth = 1000; const wide = 130; const frames = Array.from({ length: wide }, (_, index) => ({ name: `f${index}` })); Profile.flame(place, Profile.tree({ shared: { frames }, profiles: [{ samples: frames.map((_, index) => Array(depth).fill(index)), weights: frames.map(() => 1) }] })); return place.querySelectorAll(".flame button").length; })()'), 130001);
    await click('.flame button:nth-child(3)');
    assert.match(await run('document.querySelector(".readout").textContent'), /70\.0% <b>work<\/b> inclusive, 70\.0% self, .*caller app_main/);
    // The trace and the profile keep their own results.
    await click('[data-trace=stats]');
    assert.match(await text('trace-stats'), /^Whole traceLast instructions.*Window 1: 6 instructions/);
    await click('[data-trace=hot]');
    assert.match(await text('trace-profiled'), /70\.0%.*<b>work<\/b>/s);
    // The cache counters are watched while the app runs, and a command does not change the tab.
    await click('#tab-cache');
    await until('!document.getElementById("cache-start").disabled', 'the cache monitor cannot be started');
    await click('#cache-start');
    await free('the start of the cache monitor');
    assert.deepEqual([await text('problem'), await run('document.getElementById("cache-stop").disabled')], ['', false], 'the cache monitor did not start');
    const units = () => run('[...document.querySelectorAll("#cache-found tbody tr")].map((row) => [...row.cells].map((cell) => cell.textContent + (cell.querySelector("i")?.className ?? "")).join("|"))');
    await until('/^[1-9][\\d,]*$/.test(document.querySelector("#cache-found td")?.textContent)', 'no interval of the cache counters came').catch(async (error) => { throw new Error(`${error.message}, and the tab says "${await text('cache')}"`); });
    assert.match((await units())[0], /^L1 I-cache32 KB, 32-byte lines\|[\d,]+\|\d+\|1\.00%low$/);
    assert.match(await text('cache-said'), /^Counting\. These are the numbers of the last second\.$/);
    assert.deepEqual([await open(), await text('cache-on')], ['cache', 'on'], 'the start changed the tab');
    await shoot('cache', false);
    await click('[data-do=halt]');
    await free('the chip to halt again');
    assert.equal(await open(), 'cache');
    await until('/^Paused, since the target is halted/.test(document.getElementById("cache-said").textContent)', 'the monitor does not pause');
    await click('#cache-stop');
    await free('the end of the cache monitor');
    assert.match(await text('cache-said'), /^\d+ samples in [\d.]+ s/);
    assert.deepEqual(await run('[0, 1, 100000, 900000].map((fills) => { const place = document.createElement("div"); const sample = (at, count) => ({ at, took: 1, values: [at * 1e6, 0, 0, count, 0, 0, 0, 0, 0, 0] }); CacheView.draw(place, { target: "esp32c5", units: [0], on: false, samples: [sample(1, 0), sample(2, fills)] }); const cell = place.querySelector("td:last-child"); return `${cell.textContent} ${cell.firstChild.className}`; })'), ['0.00% low', '< 0.01% low', '10.00% some', '90.00% high']);
    // The function with the misses is found, counted and shown.
    process.env.STAND_IN_SEARCH = '1';
    await click('[data-do=resume]');
    await free('the chip to run for the search');
    await click('[data-cache=spots]');
    const place = await open();
    await click('#spots-find');
    await until('/sample [6-9] of 60/.test(document.getElementById("spots-said").textContent)', 'no suspect was sampled');
    await shoot('spots-menu', false);
    await click('#spots-cancel');
    await free('the search');
    assert.match(await text('spots-said'), /^Stopped before a call was counted\.$/);
    assert.match(await text('spots-found'), /app_mainNot counted yet/);
    await run('document.getElementById("spots-name").value = "app_main"; document.getElementById("spots-one").requestSubmit()');
    await free('the count of the calls');
    assert.equal(await text('spots-said'), 'app_main has 2,501 line fills in one call, from 10 calls.');
    assert.equal(await open(), place, 'the search changed the tab');
    assert.match(await text('spots-found'), /app_main2,5012,500–2,5022,600\d+$/);
    await shoot('spots', false);
    await click('#spots-found button');
    await free('the code of the function');
    // The page looks every two seconds how the chip is, and that must not take the code away.
    await new Promise((resolve) => { setTimeout(resolve, 2600); });
    assert.deepEqual([await open(), /^This is app_main from Hotspots/.test(await text('listing'))], ['code', true]);
    await click('[data-do=halt]');
    await free('the halt after the search');
    delete process.env.STAND_IN_SEARCH;
    await click(`[data-tab=${beside}]`);
    await click('[data-view=said]');
    const edge = (index) => `#listing .row.code:nth-of-type(${index}) .dot`;
    const set = () => run('[...document.querySelectorAll("#listing .dot.set")].map((one) => Number(one.dataset.point))');
    await click(edge(1));
    await free('the breakpoint');
    assert.deepEqual([await text('problem'), await set()], ['', [0x40800dbc]]);
    assert.match(await run('document.querySelector("#said .call:last-child").textContent'), /^bp 0x40800dbc 2 hw/);
    // The form beside the code takes names and software breakpoints.
    await run('document.getElementById("point-at").value = "0x40800dc0"; document.getElementById("point").requestSubmit()');
    await until('document.querySelectorAll("#listing .dot.set").length === 2 && document.body.dataset.busy === undefined', 'the form set no breakpoint');
    assert.match(await text('point-list'), /0x40800dbc.*0x40800dc0.*2 of 2 hardware triggers/s);
    await shoot('esp-breakpoints', false);
    // Both triggers are used, so a click must not go on, since that would write flash.
    await click(edge(2));
    assert.match(await text('problem'), /All 2 hardware triggers are in use/);
    assert.equal((await set()).length, 2);
    await run('document.getElementById("point-kind").value = "sw"; document.getElementById("point-at").value = "app_main"; document.getElementById("point").requestSubmit()');
    await until('/Duplicate/.test(document.getElementById("said").textContent) && document.body.dataset.busy === undefined', 'the name was not found');
    await click('#point-list [data-remove=all]');
    await free('the removal');
    assert.equal((await set()).length, 0);
    // Memory is read when asked, and a click on a value writes it.
    const enter = (value) => run(`(() => { const input = document.querySelector('.editing'); input.value = '${value}'; input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    const read = async () => {
      await run('document.getElementById("read").requestSubmit()');
      await until('document.body.dataset.busy === undefined && /^mdw/.test(document.querySelector("#said .call:last-child .sent").textContent)', 'the memory was not read');
    };
    await click('#tab-memory');
    await run('document.getElementById("memory-at").value = "app_main"');
    await read();
    assert.equal(await run('document.querySelectorAll("#cells .value").length'), 64);
    assert.match(await run('document.querySelector(".cell-row:nth-child(2)").textContent'), /^40800dcc00000004/);
    await click('#cells .value:nth-child(2)');
    await enter('0x1234567890');
    assert.match(await text('problem'), /fits into 32 bits/);
    await click('#cells .value:nth-child(2)');
    await enter('0x41424344');
    await until('document.querySelector("#cells .written")?.textContent === "41424344"', 'the value was not written');
    await free('the write');
    assert.match(await text('memory-note'), /not read back/);
    await read();
    assert.equal(await run('document.querySelectorAll("#cells .changed").length'), 1, 'a written value is not compared with the read before');
    assert.equal(await run('document.querySelector("#cells .written") === null && document.querySelector("#cells .value:nth-child(2)").textContent'), '41424344');
    assert.match(await run('document.querySelector(".cell-row .ascii").textContent'), /DCBA/);
    // The form writes several values in a row, and looks at the map of the chip first.
    const write = (at, values) => run(`document.getElementById("memory-at").value = "${at}"; document.getElementById("memory-values").value = "${values}"; document.getElementById("write").requestSubmit()`);
    await write('0x40800dc4', '0x11 0x22');
    await until('document.querySelectorAll("#cells .written").length === 2', 'the values were not written');
    await free('the write');
    assert.equal(await run('document.querySelector("#said .call:last-child .sent").textContent'), 'write_memory 0x40800dc4 32 {0x11 0x22}');
    await shoot('esp-memory', false);
    const before = await run('document.querySelectorAll("#said .call").length');
    const problem = (words) => until(`${words}.test(document.getElementById("problem").textContent) && document.body.dataset.busy === undefined`, 'the address was not checked');
    await write('0x40000000', '1');
    await problem('/is in ROM/');
    await write('0x10', '1');
    await problem('/no memory that ESP Debug Lab knows on the ESP32-C5.*again to confirm/');
    assert.equal(await run('document.querySelectorAll("#said .call").length'), before, 'a wrong address went to the chip');
    await run('document.getElementById("write").requestSubmit()');
    await until(`document.querySelectorAll("#said .call").length === ${before + 1}`, 'an address that is meant was not sent');
    await free('the write');
    await run('document.getElementById("point-kind").value = "hw"; document.getElementById("point-at").value = "0x60091000"; document.getElementById("point").requestSubmit()');
    await problem('/runs no code there/');
    await click('#tab-code');
    assert.equal(await run('document.querySelector("[data-register=a2]").disabled'), true, 'a register that OpenOCD does not list can be changed');
    await click('[data-register=a1]');
    await enter('0x55');
    await until('document.querySelector("[data-register=a1].changed")?.textContent === "0x00000055"', 'the register was not written');
    await free('the register');
    // The form takes only the registers that OpenOCD lists.
    const sent = await run('document.querySelectorAll("#said .call").length');
    const ask = (name) => run(`(() => { const input = document.getElementById('register-name'); input.value = '${name}'; input.dispatchEvent(new Event('input')); document.getElementById('register-value').value = '0x66'; document.getElementById('register').requestSubmit(); return input.validationMessage; })()`);
    assert.match(await ask('nothing'), /lists no register nothing/);
    assert.equal(await run('document.querySelectorAll("#said .call").length'), sent);
    assert.equal(await ask('a1'), '');
    await until('/0x00000066/.test(document.getElementById("register-answer").textContent)', 'the form wrote no register');
    await free('the register');
    // Above the panels are only the commands that run the chip.
    assert.equal(await run('[...document.querySelectorAll("#commands > *")].map((one) => one.querySelectorAll("button, select").length).join(" ")'), '5 3');
    // An error of OpenOCD is counted on the JTAG tab and explained in a view of it, and no command opens that.
    await run('document.getElementById("line").value = "flash probe 0"; document.getElementById("send").requestSubmit()');
    await free('the failing command');
    await until('document.querySelector("#tab-jtag .problem-count").textContent === "1"', 'the error was not explained');
    assert.equal(await run('document.getElementById("problems").getClientRects().length'), 0, 'a command opened the problems');
    await click('#tab-jtag');
    await click('#jtag-problems');
    assert.match(await text('problems'), /The chip was not halted.*1 more line follows/s);
    await shoot('esp-explained', false);
    const wide = await run('innerWidth');
    await size(390);
    assert.ok(await run('(() => { const all = [...document.querySelectorAll("[data-view]")].map((one) => one.getBoundingClientRect()); return all.every((one, at) => all.slice(at + 1).every((two) => one.right <= two.left || one.bottom <= two.top)); })()'), 'the names of the consoles overlap on a phone');
    await size(wide);
    await click('#problems .bad [data-reason]');
    assert.equal(await run('document.querySelector("#log mark").textContent'), 'Error: Target not halted');
    await click('[data-view=said]');
    // Another command in between takes the first answer back.
    await command('step');
    await run('document.getElementById("line").value = "flash erase_address 0x3f0000 0x1000"; document.getElementById("send").requestSubmit()');
    await until('/again to confirm/.test(document.getElementById("problem").textContent)', 'the question was not asked again');
    await run('document.getElementById("send").requestSubmit()');
    await until('/flash erase_address/.test(document.getElementById("happened").textContent)', 'the second send did not go out');
  }
  await free('the question');
  await command('reset halt');
  await shoot('esp-reset', false);
  for (const [width, height] of [[1280, 720], [1440, 800], [1000, 800], [720, 900], [390, 900]]) {
    await size(width, height);
    assert.equal(await run('document.documentElement.scrollWidth <= innerWidth'), true, `the ESP debug page scrolls sideways at ${width}`);
    if (width >= 1200) assert.ok(await run('document.documentElement.scrollHeight <= innerHeight'), `the ESP debug page scrolls at ${width}`);
  }
  await shoot('esp-phone');
  await size(1440);
  await command('resume');
  assert.equal(await text('status'), 'Running');
  await click('#close');
  await free('the end');
  // The recordings stay, and the same chip can be connected again from here.
  assert.equal(await text('status'), 'Session ended');
  assert.equal(await run('document.getElementById("session").hidden'), false);
  assert.equal(await run('[...document.querySelectorAll("[data-do]")].every((one) => one.disabled)'), true);
  const kept = await run('document.querySelectorAll("#history button").length');
  await shoot('esp-ended', false);
  if (!process.env.ESP_LIVE) {
    // The session goes into a file, and comes back from it as it was.
    const page = () => run('JSON.stringify([[...document.querySelectorAll("#history button")].map((one) => one.textContent), document.getElementById("said").textContent, document.getElementById("log").textContent, document.getElementById("uart-lines").textContent, document.getElementById("crash").textContent, document.getElementById("trace-text").textContent, document.getElementById("trace-profiled").textContent, document.getElementById("trace-stats").textContent, [...document.querySelectorAll("#cache > div:not(.head)")].map((one) => one.textContent).join()])');
    for (const width of [1440, 1000, 390]) {
      await size(width);
      await run('document.getElementById("keep").open = true');
      assert.equal(await run('(({ left, right }) => left >= 0 && right <= innerWidth)(document.querySelector("#keep .sheet").getBoundingClientRect())'), true, `the sheet for saving is cut off at ${width}`);
    }
    await size(1440);
    await until('/recordings, the command console/.test(document.getElementById("keep-what").textContent)', 'the page does not say what it saves');
    await shoot('esp-save', false);
    for (const view of ['uart', 'log', 'said']) await click(`[data-view="${view}"]`);
    for (const view of ['hot', 'flame', 'stats', 'calls']) await click(`[data-trace=${view}]`);
    assert.match(await text('keep-what'), /the last hardware trace, the last profile/);
    const live = await page();
    await run('window.saved = null; HTMLAnchorElement.prototype.click = function () { fetch(this.href).then((one) => one.blob()).then((blob) => { window.saved = new File([blob], this.download); }); }');
    await click('#keep-now');
    await free('the saving');
    await until('window.saved', 'no file came');
    assert.match(await run('window.saved.name'), /^esp32-c5-\d{4}-\d\d-\d\d-\d{4}\.zip$/);
    const openSaved = async () => {
      await run('(() => { const data = new DataTransfer(); data.items.add(window.saved); const input = document.getElementById("capture"); input.files = data.files; input.dispatchEvent(new Event("change")); })()');
      await until('document.body.dataset.file === "session" && document.body.dataset.busy === undefined', 'the session was not opened');
      assert.equal(await text('problem'), '');
    };
    await click('#close');
    await openSaved();
    for (const view of ['uart', 'log', 'said']) await click(`[data-view="${view}"]`);
    for (const view of ['hot', 'flame', 'stats', 'calls']) await click(`[data-trace=${view}]`);
    assert.deepEqual(JSON.parse(await page()), JSON.parse(live));
    await click('[data-trace=stats]');
    await click('#trace-stats [data-stats=whole]');
    assert.match(await text('trace-stats'), /Core 0: 1,000 instructions at 3 PCs, the whole captured trace/, 'the saved session lost the counts of the whole trace');
    await click('#trace-stats button.pc');
    assert.match(await run('document.getElementById("trace-at").textContent'), /^0x40800dc0 .*branch=taken$/);
    await click('[data-trace=calls]');
    assert.equal(await run('document.getElementById("tab-trace").hidden || document.getElementById("tab-cache").hidden'), false, 'the saved trace or the saved samples have no tab');
    assert.deepEqual([await text('status'), await text('close'), await text('name')], ['Saved session', 'Close session', 'ESP32-C5']);
    assert.match(await text('happened'), /saved on /);
    assert.equal(await run('["send", "commands", "keep", "again"].some((id) => document.getElementById(id).offsetParent !== null)'), false, 'a file has controls of a chip');
    assert.match(await text('next'), /Why/);
    assert.match(await run('document.querySelector("#history [aria-pressed=true]").textContent'), new RegExp(`\\. ${await run('document.querySelector("#next code").textContent')} `));
    // A recording of the page can stand beside one of the file.
    await run('const both = document.getElementById("compare"); both.value = [...both.options].find((one) => /^Live/.test(one.textContent)).value; both.dispatchEvent(new Event("change"))');
    assert.match(await text('beside'), /Live \d+\. /);
    await shoot('esp-saved', false);
    // The crash of the file has its tab, without the button that asks a chip, and the problems come from its log.
    await click('#tab-crash');
    assert.match(await text('crash-found'), /From the .*, by esp-/);
    assert.equal(await run('document.getElementById("crash-now").getClientRects().length'), 0);
    await click('#tab-jtag');
    await click('#jtag-problems');
    assert.match(await text('problems'), /The chip was not halted/);
    // What the page had before comes back when the file is closed.
    await click('#close');
    assert.equal(await run('document.getElementById("start").hidden'), false);
    await click('#find');
    await free('the search');
    await click('[data-board]');
    await free('the connection after the file');
    assert.equal(await run('document.querySelectorAll("#history button").length'), kept + 1);
    await click('#close');
    await free('the end');
    assert.equal(await run('document.querySelectorAll("#history button").length'), kept + 1);
  }
  assert.equal(await text('again'), 'Start session');
  const consoles = () => run('["said", "log", "uart-lines", "crash-found"].map((id) => document.getElementById(id).textContent).join()');
  const before = await consoles();
  if (!process.env.ESP_LIVE) {
    // A start that fails says why, and what the consoles had before is gone.
    process.env.STAND_IN_BROKEN = '1';
    await click('#again');
    await free('the failed start');
    delete process.env.STAND_IN_BROKEN;
    assert.match(await text('problem'), /OpenOCD has ended/);
    for (const view of ['uart', 'log', 'said']) await click(`[data-view="${view}"]`);
    assert.equal(await text('said'), '');
    assert.equal(await text('crash-found'), '');
    assert.match(await text('log'), /Error/);
    assert.equal(await run('(() => { const lines = document.getElementById("log").textContent.split("\\n").filter((one) => one.startsWith("Error")); return lines.length - new Set(lines).size; })()'), 0, 'the errors stand there twice');
    assert.match(await text('trace-text'), /^No (trace captured|profile) yet/, 'the trace of the last session is still there');
    await click('[data-trace=stats]');
    assert.match(await text('trace-stats'), /^No trace captured yet/, 'the counts of the last session are still there');
    await click('[data-trace=calls]');
    assert.ok((await consoles()).length < before.length);
  }
  await click('#again');
  await free('the second connection');
  assert.equal(await text('problem'), '');
  assert.equal(await text('status'), 'Running');
  assert.equal(await text('again'), 'Restart session');
  await click('#again');
  await free('the restart');
  assert.equal(await text('problem'), '');
  assert.equal(await run('document.querySelectorAll("#history button").length'), kept + (process.env.ESP_LIVE ? 2 : 3));
  await click('#close');
  await free('the end');
  await click('#close');
  assert.equal(await run('document.getElementById("start").hidden'), false);
  if (!process.env.ESP_LIVE) {
    // Other chips have no cache monitor, and no Cache monitor tab.
    Object.assign(process.env, { STAND_IN_TARGET: 'esp32c6', STAND_IN_CORE: '1', STAND_IN_HALTS: 'crash' });
    await click('#close');
    await click('#find');
    await free('the search for another chip');
    await click('[data-board]');
    await free('the connection to another chip');
    delete process.env.STAND_IN_TARGET;
    delete process.env.STAND_IN_CORE;
    delete process.env.STAND_IN_HALTS;
    for (let times = 0; times < 2; ++times) {
      if (await text('status') === 'Running') await command('halt');
      await click('[data-do=resume]');
      await free('the start of an app that crashes');
      await until('/The app crashed, at 0x40800dbe/.test(document.getElementById("happened").textContent)', 'the page does not say that the app crashed');
    }
    assert.equal(await run('document.getElementById("tab-cache").hidden'), true);
    // A chip with more than one core says which one the page shows.
    await command('halt');
    assert.equal(await text('status'), 'Halted, core 1');
    await shoot('cache-off', false);
    await click('#close');
    await free('the end with the other chip');
    await click('#close');
    await click('#find');
    await free('the search after it');
    const code = Array(4).fill([0x01, 0xa0]).flat();
    const ram = Buffer.alloc(0x60000);
    Buffer.from(code).copy(ram, 0xdbc);
    ram.writeUInt32LE(0x40803000, 0x110);
    const image = path.join(drive.profile, 'lockup.bin');
    fs.writeFileSync(image, ram);
    Object.assign(process.env, { STAND_IN_HALTS: 'point', STAND_IN_CRASH: image, ESP_DEBUG_LAB_PYTHON: path.join(__dirname, 'esp', 'idf-python.js') });
    await click('[data-board]');
    await free('the connection after it');
    assert.equal(await run('document.getElementById("tab-cache").hidden'), false);
    // A lockup prints nothing but its reset, so the target is halted before the next one.
    await click('[data-view=uart]');
    await click('#uart-listen');
    await until('document.getElementById("uart-state").textContent === "usbtest, 115200"', 'nobody listens for the lockup');
    fs.writeSync(app, '\nrst:0x1a (CPU_LOCKUP),boot:0x18 (SPI_FAST_FLASH_BOOT)\nCore0 Saved PC:0x40800102\n');
    await until('!document.getElementById("uart-crash").hidden', 'the lockup is not seen');
    await click('#uart-crash');
    await free('the lockup without a file');
    assert.match(await text('crash-found'), /The CPU locked up.*CPU_LOCKUP/s);
    await shoot('lockup', false);
    await click('[data-before]');
    await free('the wait without a file');
    assert.match(await text('problem'), /Add the matching application ELF/);
    await giveElf(makeElf('_panic_handler', 0x40800dbc, code, null, {}, [['g_exc_frames', 0x40800100, 4], ['pxCurrentTCBs', 0x40800110, 4], ['port_uxInterruptNesting', 0x40800118, 4]]));
    await until('document.getElementById("elf-name").textContent === "app.elf"', 'the file of the lockup is not there');
    await free('the file of the lockup');
    await click('[data-before]');
    await until('/From the registers and the RAM of the halted target/.test(document.getElementById("crash-found").textContent)', 'the crash before the lockup is not explained');
    assert.deepEqual(await run('[...document.querySelectorAll("#said .call .sent")].slice(-4).map((one) => one.textContent)'), ['reset halt', 'bp 0x40800dbc 2 hw', 'resume', 'rbp 0x40800dbc']);
    for (const name of ['STAND_IN_HALTS', 'STAND_IN_CRASH', 'ESP_DEBUG_LAB_PYTHON']) delete process.env[name];
    await click('#close');
    await free('the end after it');
  }
});
