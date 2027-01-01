// Opens recordings from files in the installed Chrome. It needs no chip and no OpenOCD. Run with
// `node tests/browser-captures.js [folder for screenshots] [capture ...]`. The captures named
// there are opened as well, and only their counts and times are printed.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const drive = require('./chrome.js');
const { createServer } = require('../server/server.js');

const { ramCore } = require('../server/crash.js');
const makeElf = require('./esp/elf.js');

const server = createServer({ key: 'test' });
const synthetic = (name) => path.join(__dirname, 'esp', 'captures', `${name}.oujt`);

drive(server, 'Capture', async ({ send, run, press, size, visit, until, shoot }) => {
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const text = (id) => run(`document.getElementById('${id}').textContent`);
  const click = (selector) => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const theme = (value) => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });
  const open = async (file, input = 'more') => {
    const { root } = await send('DOM.getDocument');
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: `#${input}` });
    await run('document.body.dataset.busy = "asked"');
    await send('DOM.setFileInputFiles', { nodeId, files: [file] });
    await until('document.body.dataset.busy === undefined', 'the recording did not open');
  };
  // Opens every row of one kind that is in sight and closed.
  const unfold = (kind) => run(`{ let next; while ((next = document.querySelector('#tree .leaf.${kind}[aria-expanded=false] .fold'))) next.click(); }`);
  const chosen = () => run('document.querySelector("#tree .leaf.chosen")?.textContent');
  await size(1440);
  await theme('light');
  await visit(`http://127.0.0.1:${server.address().port}/#key=test`);

  // What cannot be read is refused, and the start page stays.
  await open(synthetic('newer-major'), 'capture');
  assert.match(await text('problem'), /version 1\.0/);
  await open(path.join(__dirname, 'chrome.js'), 'capture');
  assert.match(await text('problem'), /no recording and no log/);
  assert.equal(await run('document.getElementById("start").hidden'), false);

  // A log opens with the same button. It lists the commands, finds lines and leads back to them.
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'esp-debug-lab-test-'));
  const log = path.join(folder, 'openocd.log');
  fs.writeFileSync(log, ['Open On-Chip Debugger v0.12.0-test', ...Array.from({ length: 3000 }, (_, at) => (at % 100 === 0 ? `Debug: ${at} ${at} command.c:82 script_debug(): command - reg a${at / 100}` : `Debug: ${at} ${at} riscv.c:1 look(): <i>line</i> ${at}`)), 'Error: 3000 3000 core.c:291 probe(): auto_probe failed'].join('\n'));
  await open(log, 'capture');
  assert.equal(await text('problem'), '');
  assert.match(await text('log-about'), /v0\.12\.0-test, 3,002 lines, 1 error, 0 warnings/);
  assert.equal(await text('status'), 'Log');
  assert.deepEqual(await run('["start", "session", "commands"].map((id) => document.getElementById(id).getClientRects().length)'), [0, 0, 0]);
  assert.ok(await run('document.querySelectorAll("#log-lines .line").length < 100'), 'only the lines in sight are drawn');
  // The error at the end is only a consequence, which no entry explains by itself.
  assert.match(await text('log-reasons'), /^Add sdkconfig.*Other errors and warnings 1.*auto_probe failed$/s);
  await click('[data-command="7"]');
  assert.match(await run('document.querySelector("#log-lines .chosen").textContent'), /command - reg a7$/);
  await shoot('log-open', false);
  await run('{ const list = document.getElementById("log-level"); list.value = "4"; list.dispatchEvent(new Event("change")); }');
  assert.match(await text('log-found'), /^1 line\./);
  assert.match(await text('log-lines'), /auto_probe failed$/);
  await click('#log-lines .line');
  assert.match(await run('document.querySelector("#log-lines .chosen").textContent'), /auto_probe failed/);
  assert.ok(await run('document.querySelectorAll("#log-lines .line").length > 10'), 'the line stands among the others');
  assert.match(await run('document.querySelector("#log-commands [aria-pressed=true]").textContent'), /reg a29error/);
  await shoot('log-error', false);
  // With the sdkconfig of the project the cause that fits comes first.
  const config = path.join(folder, 'sdkconfig');
  const add = async (words) => {
    fs.writeFileSync(config, words);
    const { root } = await send('DOM.getDocument');
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '#log-reasons input[type=file]' });
    await send('DOM.setFileInputFiles', { nodeId, files: [config] });
  };
  fs.writeFileSync(log, ['Open On-Chip Debugger v0.12.0-esp32-20230921', 'Info : JTAG tap: esp32c6.tap0 tap/device found: 0x0000dc25', 'Error: Algorithm run failed (-302)!', 'Error: Failed to run flasher stub (-302)!'].join('\n'));
  await open(log);
  assert.doesNotMatch(await text('log-reasons'), /fits this/);
  await add('nothing');
  await until('/This is no sdkconfig/.test(document.getElementById("log-reasons").textContent)', 'a wrong file was not refused');
  await add('CONFIG_IDF_TARGET="esp32c6"\nCONFIG_ESPTOOLPY_FLASHSIZE="2MB"\nCONFIG_ESP_WIFI_PASSWORD="secret"\n');
  await until('document.querySelector("#log-reasons ol > li:first-child .fits") !== null', 'the cause that fits is not the first');
  assert.match(await text('log-reasons'), /esp32c6, 2MB of flash/);
  assert.doesNotMatch(await run('document.documentElement.innerHTML'), /secret/);
  await run('document.querySelector("#log-reasons .fits").scrollIntoView({ block: "center" })');
  await shoot('log-sdkconfig', false);
  assert.match(await text('log-reasons'), /The chip is an esp32c6, as in the sdkconfig/);
  await click('#log-reasons [data-config=remove]');
  await until('document.querySelector("#log-reasons .fits") === null', 'the sdkconfig is still used');
  await add('CONFIG_IDF_TARGET="esp32s3"\n');
  await until('/for the esp32s3, but the chip is an esp32c6/.test(document.querySelector("#log-reasons .against")?.textContent)', 'an sdkconfig of another chip was not noticed');
  await run('document.getElementById("log-reasons").scrollTop = 0');
  await shoot('log-other-chip', false);
  fs.writeFileSync(log, ['Open On-Chip Debugger v0.12.0-esp32-20251215', ...Array.from({ length: 500 }, (_, at) => `Debug: ${at} ${at} riscv.c:1 look(): ${at}`), 'Info : 500 500 adapter.c:1 adapter_init(): clock speed 5000 kHz', 'Error: 500 500 core.c:1 probe(): JTAG scan chain interrogation failed: all ones', 'Error: 501 501 core.c:1 probe(): Check JTAG interface, timings, target power, etc.'].join('\n'));
  await open(log);
  assert.match(await text('log-reasons'), /does not answer on the JTAG wires.*USB adapter answered.*all ones.*1 more line follows from this.*Possible causes/s);
  await click('#log-reasons .bad [data-reason]');
  assert.match(await run('document.querySelector("#log-lines .chosen").textContent'), /all ones/);
  await shoot('log-explained', false);
  fs.rmSync(folder, { recursive: true });

  await open(synthetic('halt'));
  assert.equal(await text('problem'), '');
  assert.match(await text('happened'), /USB\/JTAG recording of OpenOCD/);
  assert.equal(await run('["commands", "elf", "tab-code"].every((id) => document.getElementById(id).getClientRects().length === 0)'), true, 'nothing offers a command');
  assert.match(await text('detail'), /JTAG scan chain.*esp32c5\.tap1.*selected/s);
  assert.match(await text('tree'), /⚑ halt begin.*⚑ halt end/s);
  await shoot('capture-open', false);

  // From a step to its access, to the transfers that carried it, and back.
  await unfold('step');
  assert.equal(await run('document.querySelectorAll("#tree .usb").length'), 0);
  await run('[...document.querySelectorAll("#tree .access")].find((one) => /write.*dmcontrol/.test(one.textContent)).click()');
  assert.match(await text('detail'), /Write dmcontrol.*haltreq.*USB transfers.*1 transfer with 19 bytes in 120 µs.*Gap before.*#\d+.*out →write dmcontrol = 0x80000001.*120 µs.*OKFlush.*← indmcontrol accepted/s);
  assert.ok(await run('document.querySelectorAll("#lanes .related").length > 0'), 'the timeline shows its transfers');
  await shoot('capture-access', false);
  await click('#detail [data-entry]');
  assert.match(await text('detail'), /A transfer to the adapter, #\d+.*0000.*JTAG accesses in it.*Called.*Returned.*The call took.*Requested.*Result.*OK.*JTAG queue.*TDO bits expected/s);
  assert.match(await chosen(), /out → #\d+/);
  assert.match(await text('meaning'), /Byte 0 is two commands for the adapter\..*TMS/s);
  await run('document.getElementById("dump").focus()');
  await press('ArrowRight');
  assert.match(await text('meaning'), /Byte 1 is/);
  await shoot('capture-usb', false);
  const number = /#(\d+)/.exec(await chosen())[1];
  await run('[...document.querySelectorAll("#detail [data-item]")].find((one) => /write dmcontrol/.test(one.textContent)).click()');
  assert.match(await chosen(), /write dmcontrol/);
  assert.match(await run('document.querySelector("#tree .usb.near").textContent'), new RegExp(`#${number} `));
  // The signals of the same access. A bit, its clock and its bytes are marked together.
  const names = () => run('[...document.querySelectorAll("#signals .cells .on[data-cell]")].map((one) => one.textContent).join()');
  await click('#jtag-signals');
  assert.match(await text('signals'), /\d+-bit scan\. It sends write dmcontrol\./);
  assert.equal(await run('document.querySelector("[data-scan=question]").getAttribute("aria-pressed")'), 'true');
  await run('document.getElementById("wave").focus()');
  for (let times = 0; times < 33; ++times) await press('ArrowRight');
  assert.match(await text('probe'), /TDI 1.*Shift-DR, data\[31\].*bit 31 for dmcontrol, in the field haltreq/s);
  assert.match(await names(), /^[0-9a-f]{2},[0-9a-f]{2}$/);
  await shoot('capture-signals', false);
  // Zooming keeps the cursor in sight.
  const reading = await text('probe');
  await click('[data-wide="2"]');
  assert.equal(await text('probe'), reading);
  assert.equal(await run('(() => { const wave = document.getElementById("wave").getBoundingClientRect(); const cursor = document.querySelector("#wave .cursor").getBoundingClientRect(); return cursor.left >= wave.left - 1 && cursor.right <= wave.right + 1 && document.getElementById("wave").scrollWidth > wave.width * 1.5; })()'), true);
  await click('[data-wide="0.5"]');
  await click('#signals .back [data-cell]');
  assert.match(await text('probe'), /TDO [01]/);
  await click('[data-scan=answer]');
  assert.match(await text('signals'), /returns the response to write dmcontrol/);
  assert.match(await chosen(), /write dmcontrol/, 'the access stays chosen');
  // Another scan is chosen in the list too, and the signals stay in view.
  await click('[data-scan="-1"]');
  assert.equal(await run('document.getElementById("signals").hidden'), false);
  assert.match(await chosen(), /write dmcontrol/);
  await click('[data-scan="-1"]');
  assert.match(await chosen(), /read dmstatus/);
  await run('document.querySelector("#tree .mark").click()');
  assert.match(await text('signals'), /No JTAG clock belongs to this/);
  await click('#jtag-detail');
  // The keyboard walks the list and the timeline.
  await run('document.getElementById("tree").focus()');
  await press('Home');
  assert.match(await text('detail'), /⚑ halt begin.*does not prove/s);
  await run('document.getElementById("lanes").focus()');
  await press('ArrowRight');
  assert.match(await chosen(), /out → #1/);
  await press('ArrowRight');
  assert.match(await text('detail'), /An answer from the adapter, #2.*holds what TDO showed/s);
  await click('#jtag-cost');
  assert.match(await text('cost'), /USB IN calls750 µs.*USB OUT calls720 µs/s);

  // A failure is seen while its step is closed.
  await theme('dark');
  await open(synthetic('failed-in'));
  assert.match(await text('tree'), /1 USB transfer failed.*USB recovery started.*USB recovery succeeded.*read hart state/s);
  assert.equal(await run('document.querySelector("#tree .step").textContent.includes("accepted")'), false, 'a step without an answer claims no success');
  assert.ok(await run('document.querySelectorAll("#lanes .wrong-call").length > 0'));
  await unfold('step');
  await unfold('access');
  await run('[...document.querySelectorAll("#tree .usb")].find((one) => /TIMEOUT/.test(one.textContent)).click()');
  assert.match(await text('detail'), /TIMEOUT, -7/);
  await shoot('capture-failed', false);
  await open(synthetic('control-reset'));
  await run('[...document.querySelectorAll("#tree .usb")].find((one) => /SETIO/.test(one.textContent)).click()');
  assert.match(await text('detail'), /Control transfer, SETIO.*Request1/s);
  await open(synthetic('overflow'));
  assert.match(await text('happened'), /Not complete.*3 records are missing/);
  await open(synthetic('metadata-only'));
  assert.match(await text('detail'), /no bytes/);
  await run('document.querySelector("#tree .usb").click()');
  await click('#jtag-signals');
  assert.match(await text('signals'), /does not hold the bytes/);
  await click('#jtag-detail');
  await open(synthetic('header-only'));
  assert.equal(await text('problem'), '');

  // The words in a file come from outside, so they must stay words.
  const hostile = path.join(drive.profile, 'hostile<b>.oujt');
  fs.writeFileSync(hostile, Buffer.from(fs.readFileSync(synthetic('halt')).toString('latin1').replaceAll('halt begin', '<i id=bad>').replaceAll('esp32c5.tap1', '<b id=bad2>1'), 'latin1'));
  await open(hostile);
  assert.match(await text('tree'), /<i id=bad>/);
  assert.match(await text('detail'), /<b id=bad2>1/);
  await run('document.querySelector("#tree .mark").click()');
  assert.equal(await run('document.querySelectorAll("#bad, #bad2").length'), 0);

  // The signals at every width.
  await open(synthetic('halt'));
  await unfold('step');
  await run('[...document.querySelectorAll("#tree .access")].find((one) => /write.*dmcontrol/.test(one.textContent)).click()');
  await click('#jtag-signals');
  await shoot('capture-signals-dark', false);
  for (const width of [1280, 1000, 720, 390]) {
    await size(width);
    assert.equal(await run('document.documentElement.scrollWidth <= innerWidth'), true, `the signals scroll the page sideways at ${width}`);
    assert.match(await text('probe'), /Clock \d+/);
  }
  await run('document.getElementById("signals").scrollIntoView()');
  await shoot('capture-signals-390', false);
  await click('#jtag-detail');
  await size(1440);

  // Two recordings from files side by side, and every width.
  await theme('light');
  await open(synthetic('split-repeat'));
  await run('const other = document.getElementById("compare"); other.value = other.options[1].value; other.dispatchEvent(new Event("change"))');
  assert.match(await text('cost'), /Empty bars are \d+\. /);
  await shoot('capture-compare', false);
  for (const [width, height] of [[1280, 720], [1440, 800], [1000, 800], [720, 900], [390, 900]]) {
    await size(width, height);
    assert.equal(await run('document.documentElement.scrollWidth <= innerWidth'), true, `a recording scrolls sideways at ${width}`);
    if (width >= 1200) assert.ok(await run('document.documentElement.scrollHeight <= innerHeight'), `a recording scrolls at ${width}`);
    if (width < 1200) await shoot(`capture-${width}`);
  }
  await size(1440);

  for (const [index, file] of process.argv.slice(3).entries()) {
    const start = Date.now();
    await open(file);
    const opened = Date.now() - start;
    assert.equal(await text('problem'), '');
    assert.equal(await text('name'), path.basename(file));
    const cost = await run(`(async () => {
      const tick = () => new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
      const time = async (work) => { const start = performance.now(); work(); await tick(); return Math.round(performance.now() - start); };
      const tree = document.getElementById('tree');
      const step = document.querySelector('#tree .step.memory') ?? document.querySelector('#tree .step[aria-expanded=false]');
      const result = { step: await time(() => step.click()) };
      const more = document.querySelector('[data-more]');
      if (more) result.more = await time(() => more.click());
      const access = document.querySelector('#tree .access[aria-expanded=false] .fold');
      if (access) result.access = await time(() => access.click());
      result.scroll = await time(() => { tree.scrollTop = tree.scrollHeight / 2; });
      tree.scrollTop = 0;
      await tick();
      const usb = document.querySelector('#tree .usb');
      if (usb) result.choose = await time(() => usb.click());
      result.zoom = await time(() => document.querySelector('[data-zoom="in"]').click());
      result.all = await time(() => document.querySelector('[data-zoom="all"]').click());
      result.bars = document.querySelectorAll('#lanes rect').length;
      result.rows = tree.scrollHeight / 27;
      window.measured = result;
    })()`).then(() => until('window.measured', 'the times did not come')).then(() => run('[JSON.stringify(window.measured), window.measured = null][0]'));
    console.log(path.basename(file), `opened in ${opened} ms`, cost);
    await shoot(`capture-real-${index}`, false);
    // A step that ran the program buffer shows its program, if this file has one.
    const ran = await run(`(() => { const one = [...document.querySelectorAll('#tree .step')].find((each) => /run the program buffer/.test(each.textContent)); one?.click(); return one?.textContent ?? ''; })()`);
    if (ran) {
      assert.match(await text('detail'), /The program that the hart ran.*progbuf0/s);
      await shoot(`capture-program-${index}`, false);
    }
  }

  // The second sample has only a core dump, which names a suspect and not the code.
  await open(path.join(__dirname, '..', 'web', 'samples', 'heap-crash.zip'));
  assert.equal(await text('problem'), '');
  assert.match(await run('document.getElementById("crash-found").textContent'), /^Likely.*in block_link_next\(\) during free\(\)\..*Primary suspect a heap block referenced by upload, 16 bytes.*s_readings Queue full, 6 of 6 items.*s_radio Mutex, held.*Held by upload/s);

  // The sample of the README shows every result of the Memory tab without a chip.
  await open(path.join(__dirname, '..', 'web', 'samples', 'esp32c5-session.zip'));
  assert.equal(await text('problem'), '');
  assert.match(await text('next'), /^Command timing resume 4\.0 ms in total/);
  await click('#history>button:nth-of-type(4)');
  assert.match(await text('next'), /^Command timing step 46\.1 ms in total/, 'the summary belongs to the chosen command');
  // On a low screen the zoom buttons take room from the list on this tab only.
  await size(1280, 720);
  await click('#history>button:last-of-type');
  for (const name of ['#tab-memory', '#tab-jtag']) {
    await click(name);
    await until('(() => { const [list, one] = ["#history", "#history [aria-pressed=true]"].map((name) => document.querySelector(name).getBoundingClientRect()); return one.right <= list.right + 1 && one.left >= list.left - 1; })()', 'the chosen recording is out of sight');
  }
  await size(1440);
  await click('#tab-memory');
  assert.deepEqual(await run('[...document.querySelectorAll("[data-memory]:not([hidden])")].map((one) => one.dataset.memory)'), ['live', 'changes', 'heap']);
  await click('[data-memory=changes]');
  assert.match(await text('changes-found'), /Write to demo_dropped_samples by queue_task\(\) at \S*main\.c:\d+.*changed from 0 to 1\./s);
  await shoot('sample-changes', false);
  await click('[data-memory=heap]');
  await until('document.querySelector(".heap-strip path")', 'the heap is not drawn');
  await run('[...document.querySelectorAll(".heap-owners button")].find((one) => one.textContent === "s_queue").click()');
  assert.match(await text('heap-found'), /It is a queue with 64 of 64 items.*so it is full/s);
  await run('document.querySelector(".heap-block").scrollIntoView({ block: "end" })');
  await shoot('sample-heap', false);
  await click('#close');
  assert.equal(await run('document.getElementById("start").hidden'), false);
  await shoot('capture-start', false);

  // Each example of the start page opens at its own place.
  for (const [index, there] of [[0, '#crash-found'], [1, '#detail'], [2, '#crash-found'], [3, '#trace-profiled'], [4, '#memory-live'], [5, '#cache-spots']]) {
    await run(`document.querySelectorAll('[data-example]')[${index}].click()`);
    await until(`document.body.dataset.busy === undefined && document.querySelector('${there}').getClientRects().length`, `example ${index + 1} did not open at ${there}`);
    assert.equal(await text('problem'), '');
    if (index === 0) assert.match(await run('document.getElementById("crash-found").textContent.trim()'), /^Confirmed Heap corruption detected\. Corrupting write by copy_name\(\).*A heap block referenced by upload, 16 bytes at 0x4085ed94, overflowed into the adjacent heap header.*Captured by/s);
    if (index === 2) assert.doesNotMatch(await run('document.getElementById("crash-found").textContent'), /Confirmed|copy_name/);
    if (index === 1) assert.match(await text('next') + await run('document.getElementById("detail").textContent'), /4\.0 ms in total.*request hart resume/s, 'the start page names another step');
    await shoot(`example-${index + 1}`, false);
    await click('#close');
  }

  // A core dump from a file waits for the ELF file of its app, and needs no chip.
  const place = fs.mkdtempSync(path.join(os.tmpdir(), 'esp-debug-lab-files-'));
  try {
    process.env.ESP_DEBUG_LAB_PYTHON = path.join(__dirname, 'esp', 'idf-python.js');
    const file = (name, content) => {
      fs.writeFileSync(path.join(place, name), content);
      return path.join(place, name);
    };
    const app = file('app.elf', makeElf('app_main', 0x40800dbc, Array(4).fill([0x01, 0xa0]).flat()));
    const dump = file('field.elf', Buffer.concat([ramCore({ chip: 'esp32c5', ram: Buffer.alloc(64), address: 0x40803100 }), Buffer.from('ESP_RISCV_TRACE')]));
    await open(app, 'capture');
    assert.match(await text('problem'), /open a core dump first/);
    // A log can have only the reset reasons, which need no ELF file.
    await open(file('uart.log', 'rst:0x1a (CPU_LOCKUP),boot:0x18\n'.repeat(3)), 'capture');
    assert.match(await text('crash-found'), /The CPU locked up.*CPU_LOCKUP 3 times/s);
    assert.deepEqual([await text('next'), await run('document.getElementById("crash-elf").hidden'), await run('document.querySelector("[data-before]")')], ['', true, null]);
    await shoot('log-lockup', false);
    // A log can have a core dump and, after it, another reset.
    await open(file('both.log', `abort() was called at PC 0x40800dbe on core 0\n== CORE DUMP START ==\n${fs.readFileSync(dump).toString('base64')}\n== CORE DUMP END ==\nRebooting...\nrst:0x1a (CPU_LOCKUP),boot:0x18\n`), 'capture');
    assert.match(await text('crash-found'), /The CPU locked up/);
    assert.deepEqual([await text('problem'), await run('document.getElementById("crash-elf").hidden')], ['', false]);
    await open(app, 'file');
    assert.match(await text('crash-found'), /The CPU locked up.*printed before this reset.*by esp-coredump/s);
    await open(dump, 'capture');
    assert.deepEqual([await text('problem'), await text('name'), await text('crash-found')], ['', 'field.elf', '']);
    assert.match(await text('next'), /Add the ELF file/);
    assert.deepEqual(await run('[...document.querySelectorAll("[data-tab]")].filter((one) => one.getClientRects().length).map((one) => one.dataset.tab)'), ['crash']);
    await shoot('dump-open', false);
    await open(app, 'file');
    assert.deepEqual([await text('problem'), await text('name')], ['', 'ESP32-C5']);
    const seen = async () => {
      assert.match(await text('crash-found'), /From the core dump file.*, by esp-coredump/s);
      assert.deepEqual(await run('[...document.querySelectorAll("#crash-tasks option")].map((one) => one.textContent)'), ['<b>main</b>, crashed', 'IDLE']);
      assert.match(await run('document.querySelector("#crash-tasks .now").textContent'), /40800dbe/);
      assert.match(await run('document.querySelector("#crash-tasks .registers").textContent'), /pc0x40800dbe/);
      // What the hardware trace shows leads to the exact instruction.
      assert.match(await run('document.querySelector("#crash-tasks .places").textContent'), /Origin of the bad valueapp_main\(\).*newest firstapp_main\(\) called 0x40000010/);
      await click('#crash-tasks [data-frame="2"]');
      assert.equal(await run('document.querySelector("#crash-tasks .note").textContent'), 'This instruction gave ra the value 0x00000004, read from 0x40801000.');
      await click('#crash-tasks [data-frame="1"]');
      assert.match(await run('document.querySelector("#crash-tasks .listing").textContent'), /has no code at 0x00000004/);
      await run('{ const tasks = document.querySelector("#crash-tasks select"); tasks.value = 1; tasks.dispatchEvent(new Event("change")); }');
      assert.match(await run('document.querySelector("#crash-tasks .listing").textContent'), /calls of this task are not known/);
    };
    await seen();
    await shoot('dump', false);
    // It is saved as a session, which shows the same without the server and the ELF file.
    await run('HTMLAnchorElement.prototype.click = function () { fetch(this.href).then((one) => one.blob()).then((blob) => { window.saved = new File([blob], this.download); }); }');
    await click('#keep-now');
    await until('window.saved', 'no file came');
    await run('{ const given = new DataTransfer(); given.items.add(window.saved); const input = document.getElementById("more"); input.files = given.files; document.body.dataset.busy = "asked"; input.dispatchEvent(new Event("change")); }');
    await until('document.body.dataset.busy === undefined', 'the saved core dump did not open');
    assert.deepEqual([await text('problem'), await text('status')], ['', 'Saved session']);
    await seen();
    await shoot('dump-saved', false);
    // Without a call in the core dump, or with one that leads into data, the callers of the trace count.
    for (const frames of [[], [{ pc: 0x40801000, name: 's_buffer', code: 0x40801000 }]]) {
      const site = { pc: 0x40800dbc, name: 'app_main', code: 0x40800dbc, at: 0x40800dbc };
      const crash = { tasks: [{ name: 'main', crashed: true, registers: [], frames, trail: { origin: [], stack: [site], last: [] } }], functions: [{ name: 'app_main', address: site.pc, code: [{ address: site.pc, word: '0001', text: 'nop' }], sources: [] }] };
      await run(`Crash.look(document.getElementById('crash-tasks'), ${JSON.stringify(crash)})`);
      assert.equal(await run('document.querySelector("#crash-tasks .calls").textContent'), `${frames.length ? '0x40801000' : ''}app_main()`);
      assert.match(await run('document.querySelector("#crash-tasks .now").textContent'), /40800dbc/);
    }
    await click('#close');
    assert.deepEqual(await run('[document.getElementById("start").hidden, document.body.hasAttribute("data-bare")]'), [false, false]);
  } finally {
    delete process.env.ESP_DEBUG_LAB_PYTHON;
    fs.rmSync(place, { recursive: true, force: true });
  }
});
