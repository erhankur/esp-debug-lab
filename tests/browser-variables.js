// Drives the Live variables and the Heap view of the page in the installed Chrome, with a stand-in for the chip. Run with
// `node tests/browser-variables.js [folder for screenshots]`.
'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const path = require('node:path');

const drive = require('./chrome.js');
const place = require('./esp/place.js');
const makeElf = require('./esp/elf.js');
const { createServer } = require('../server/server.js');

const elf = makeElf('app_main', 0x40800dbc, Array(8).fill([0x01, 0xa0]).flat(), 0x4080bf00, {}, [['s_state', 0x40801000], ['s_constant', 0x40802000]]);
Object.assign(process.env, { STAND_IN_HASH: `${0x4080bf00} ${createHash('sha256').update(elf).digest('hex').slice(0, 9)}`, STAND_IN_WORDS: `${0x40801000}=0,1,4294967295 ${0x40802000}=5.` });
const base = 0x40800000;
const server = createServer({ key: 'test', place: place(path.join(drive.profile, 'esp')), serial: { folder: drive.profile, prepare: async () => {} } });

drive(server, 'Live variables', async ({ send, run, press, size, visit, until, shoot }) => {
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const text = (id) => run(`document.getElementById('${id}').textContent`);
  const click = (selector) => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const free = (what) => until('document.body.dataset.busy === undefined', `${what} did not end`);
  const hidden = (id) => run(`document.getElementById('${id}').offsetParent === null`);
  const variable = (index) => run(`document.querySelectorAll("#live-found .watched")[${index}].textContent.replaceAll("\\n", "")`);
  await size(1440);
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await visit(`http://127.0.0.1:${server.address().port}/#key=test`);
  await click('#find');
  await free('the search');
  await click('[data-board]');
  await until('!document.getElementById("session").hidden && document.body.dataset.busy === undefined', 'there is no session');
  await click('#tab-memory');
  assert.match(await text('memory-note'), /only when you press Read, Read heap, or Start under Live variables/);
  assert.deepEqual([await hidden('read'), await hidden('live-form')], [false, true]);
  await click('[data-memory=live]');
  assert.deepEqual([await hidden('read'), await hidden('live-form')], [true, false]);
  await run('document.getElementById("live-names").value = "s_state, s_constant"; document.getElementById("live-form").requestSubmit()');
  await free('the start without a file');
  assert.match(await text('live-said'), /Add the ELF file/);
  await run(`(() => { const given = new DataTransfer(); given.items.add(new File([new Uint8Array(${JSON.stringify([...elf])})], 'app.elf')); const file = document.getElementById('file'); file.files = given.files; file.dispatchEvent(new Event('change')); })()`);
  await until('/app.elf/.test(document.getElementById("elf-name").textContent) && document.body.dataset.busy === undefined', 'the ELF file was not taken');
  await run('document.getElementById("live-form").requestSubmit()');
  await free('the start');
  assert.deepEqual([await text('live-said'), await text('live-on')], ['Watching.', 'on']);
  assert.deepEqual(await run('["trace-start", "trace-profile", "cache-start", "spots-find"].map((id) => document.getElementById(id).disabled)'), [true, true, true, true]);
  await until('/4,294,967,2950$/.test(document.querySelector("#live-found .watched").textContent)', 'the highest value is not there');
  assert.match(await variable(0), /^s_state0x40801000/);
  assert.match(await variable(1), /^s_constant0x4080200050x0000000555$/);
  // The same bits as signed numbers.
  await run('document.getElementById("live-as").value = "signed"; document.getElementById("live-as").dispatchEvent(new Event("change"))');
  assert.match(await variable(0), /1−1$/);
  await shoot('variables-live', false);
  assert.equal(await run('new Set([...document.querySelectorAll("#live-found .plot")].map((one) => one.getBoundingClientRect().width)).size'), 1, 'the plots have different times');
  // A halt is a gap, and an old value does not look like a new one.
  await click('[data-do=halt]');
  await free('the halt');
  await until('/^Paused, since the target is halted/.test(document.getElementById("live-said").textContent)', 'the monitor does not pause');
  assert.match(await variable(1), /^s_constant0x40802000––55$/);
  await click('[data-do=resume]');
  await free('the resume');
  await until('document.getElementById("live-said").textContent === "Watching."', 'the monitor does not go on');
  assert.equal(await run('document.querySelector("[role=tab][aria-selected=true]").dataset.tab'), 'memory', 'a command changed the tab');
  await run('document.getElementById("live-found").focus()');
  for (let index = 0; index < 3; ++index) await press('ArrowLeft');
  assert.match(await text('live-when'), /^\d+\.\d s ago/);
  await press('Escape');
  await click('#live-stop');
  await free('the stop');
  const said = await text('live-said');
  assert.match(said, /^\d+ samples in [\d.]+ s, with 1 gap\.$/);
  await new Promise((resolve) => { setTimeout(resolve, 1200); });
  assert.equal(await text('live-said'), said, 'samples came after the stop');
  assert.equal((await run('document.querySelector("#live-found path").getAttribute("d")')).match(/M/g).length, 2, 'the plot goes over the gap');
  for (const width of [760, 390]) {
    await size(width);
    assert.equal(await run('(() => { const box = document.querySelector(".more").getBoundingClientRect(); return [...document.querySelectorAll("#live-acts *, #live-found .watched *")].every((one) => one.getBoundingClientRect().right <= box.right + 1); })()'), true, `something is cut off at ${width}`);
    await shoot(`variables-${width}`, false);
  }
  // The heap is drawn, and a click shows the bytes of a block. Names are only text.
  await size(1440);
  await click('[data-memory=heap]');
  assert.equal(await run('document.getElementById("heap-read").disabled'), true, 'the heap of a running app was offered');
  const bytes = Buffer.alloc(1300);
  bytes.writeUInt32LE(base + 208, 104);
  bytes.writeUInt32LE(base + 204 + 300, 108); // The last word of a block is where the allocator points to.
  bytes.write('hello', 208);
  const blocks = [[104, 100, { kind: 'global', root: 'global', name: '<b>s_list</b>' }], [208, 300, { kind: 'block', root: 'global', name: '<b>s_list</b>', from: base + 104 }], [512, 200], [716, 400, null], [1120, 60], [1184, 60, null]]
    .map(([at, length, owner]) => ({ address: base + at, size: length, free: owner === undefined, owner: owner ?? undefined }));
  blocks[1].decoded = { type: '<b>item_t</b>', path: 'next', of: base + 104, says: ['It is <i>full</i>.'], rows: [{ name: 'next', type: 'item_t *', at: 0, size: 4, depth: 1, value: '0x40800068', to: base + 104 }, { name: 'id', type: 'int', at: 4, size: 4, depth: 1, value: '7' }] };
  const heaps = [{ name: 'RTC RAM', start: base + 1300, size: 100, blocks: [], unread: true }, { name: 'RAM', start: base, size: 1300, low: 60, free: 272, blocks, doubt: 'It is <b>odd</b>.' }];
  const draw = (focus) => run(`HeapView.draw(document.getElementById('heap-found'), { heaps: ${JSON.stringify(heaps)}, address: ${base}, ram: new Uint8Array(${JSON.stringify([...bytes])}) }, ${focus})`);
  const block = () => run('document.querySelector(".heap-block").textContent');
  await draw(base + 516);
  assert.match(await block(), /^200 bytes.*Free\./, 'a freed block that was damaged is not shown');
  await draw(null);
  assert.match(await block(), /^400 bytes at 0x40800\w+.*No task and no variable/, 'the largest block does not come first');
  assert.match(await text('heap-found'), /RAM0x40800000–0x40800514, 1,300 bytes.*It is <b>odd<\/b>\..*An adjacent heap begins at 0x40800514.*Used860 bytesin 4 blocksFree272 bytesin 2 blocks.*23% fragmented, with one more free block.*The whole heap, 1,300 bytes.*RTC RAM0x40800514–.*Not inspected/s);
  assert.deepEqual(await run('[...document.querySelectorAll(".heap-owners tbody tr")].map((one) => one.textContent)'), ['No owner found4602', '<b>s_list</b>4002']);
  await run('for (let left = 3; left > 0; left -= 1) document.querySelector(".heap-strip").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }))');
  assert.match(await block(), /^100 bytes at 0x40800068.*Referenced by <b>s_list<\/b>/);
  assert.equal(await run('document.querySelectorAll(".heap-bytes button").length'), 1, 'a pointer of the allocator leads somewhere');
  await click('.heap-bytes button');
  assert.match(await block(), /^300 bytes.*Referenced by the block at 0x40800068.*It is <i>full<\/i>\..*Type <b>item_t<\/b>, from the pointer next in the block at 0x40800068\..*next0x40800068item_t \*id7int.*TLSF header: 300 bytes, in use.*hello.*Show more, 44 bytes are left/s);
  assert.equal(await run('document.querySelector(".heap-block details").open'), false, 'the bytes stand before the fields');
  await click('.heap-block summary');
  await run('document.querySelectorAll(".heap-fields tbody tr")[1].dispatchEvent(new PointerEvent("pointerenter"))');
  assert.deepEqual(await run('[...document.querySelectorAll(".heap-bytes .marked")].map((one) => one.dataset.at)'), ['4']);
  await click('.heap-fields button');
  assert.match(await block(), /^100 bytes/, 'a pointer in a field leads nowhere');
  await click('.heap-bytes button');
  await click('.heap-block details > button');
  assert.doesNotMatch(await block(), /Show more/);
  // The strip zooms and moves like the timeline.
  const strip = await run('(() => { const all = document.querySelector(".heap-strip"); all.scrollIntoView({ block: "center" }); const { left, top, width } = all.getBoundingClientRect(); return { left: Math.ceil(left), width, y: top + 20 }; })()');
  const mouse = (type, part, more = {}) => send('Input.dispatchMouseEvent', { type, x: strip.left + strip.width * part, y: strip.y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...more });
  const ends = () => run('document.querySelector(".heap-ends").textContent');
  await mouse('mousePressed', 600 / 1300);
  await mouse('mouseReleased', 600 / 1300);
  assert.match(await block(), /^200 bytes.*Free\./);
  await click('.heap-holes button');
  assert.match(await block(), /^60 bytes.*Other free block 1 of 1\. It lies between no owner and no owner/);
  await mouse('mouseWheel', 0, { button: 'none', buttons: 0, deltaX: 0, deltaY: -100, modifiers: 2 });
  await until('document.querySelector(".heap-ends").textContent === "0x408000000x4080028a"', 'the wheel does not zoom');
  await mouse('mousePressed', 0.5);
  await mouse('mouseMoved', 0.3);
  await mouse('mouseMoved', 0.1);
  await mouse('mouseReleased', 0.1);
  await until('document.querySelector(".heap-ends").textContent === "0x408001040x4080038e"', 'a drag does not move the strip');
  assert.match(await block(), /^60 bytes/, 'a drag chose a block');
  await click('.heap-bar [title="Show the whole heap"]');
  for (let time = 0; time < 3; time += 1) await click('.heap-bar [title="Zoom in"]');
  await until('document.querySelector(".heap-ends").textContent.endsWith("0x4080049c")', 'the chosen block does not stay whole');
  await click('.heap-bar [title="Show the whole heap"]');
  assert.equal(await ends(), '0x408000000x40800514');
  for (const width of [1440, 760, 390]) {
    await size(width);
    await until('(() => { const box = document.querySelector(".more").getBoundingClientRect(); return [...document.querySelectorAll("#heap-acts *, .heap *:not(.heap-bytes *), .heap-owners *")].every((one) => one.getBoundingClientRect().right <= box.right + 1); })()', `the heap is cut off at ${width}`);
    await shoot(`heap-${width}`, false);
  }
  await click('[data-memory=live]');
  await size(1440);
  // The timeline has the same zoom, and a drag there chooses nothing either.
  Object.assign(strip, await run('(() => { document.getElementById("lanes").scrollIntoView({ block: "center" }); const { left, top, width } = document.getElementById("lanes").getBoundingClientRect(); return { left, width, y: top + 60 }; })()'));
  const lanes = () => run('document.getElementById("lanes").innerHTML');
  const chosen = () => run('document.querySelectorAll("#lanes .chosen").length');
  await click('[data-zoom=all]');
  const seen = [await lanes(), await chosen()];
  await mouse('mouseWheel', 0.5, { button: 'none', buttons: 0, deltaX: 0, deltaY: -100, modifiers: 2 });
  await until(`document.getElementById("lanes").innerHTML !== ${JSON.stringify(seen[0])}`, 'the wheel does not zoom the timeline');
  seen[0] = await lanes();
  await mouse('mousePressed', 0.5);
  await mouse('mouseMoved', 0.3);
  await mouse('mouseReleased', 0.3);
  await until(`document.getElementById("lanes").innerHTML !== ${JSON.stringify(seen[0])}`, 'a drag does not move the timeline');
  assert.equal(await chosen(), seen[1], 'a drag chose something in the timeline');
  await mouse('mousePressed', 0.5);
  await mouse('mouseReleased', 0.5);
  await until('document.querySelector("#lanes .chosen")', 'a click chooses nothing in the timeline');
  // The file has it all, and it opens without a chip.
  await click('#keep summary');
  await until('/live variables, which can be private/.test(document.getElementById("keep-what").textContent)', 'nobody warns of the values');
  await run('window.kept = new Promise((resolve) => { const make = URL.createObjectURL; URL.createObjectURL = (blob) => { resolve(blob); return make.call(URL, blob); }; }); void 0');
  await run('HTMLAnchorElement.prototype.click = () => {}');
  await click('#keep-now');
  await free('the saving');
  const before = await run('document.getElementById("live-found").innerHTML');
  await click('#close');
  await free('the end');
  assert.equal(await run('document.getElementById("live-found").innerHTML'), before, 'the end of the session changed the plots');
  await run('window.kept.then((blob) => { const given = new DataTransfer(); given.items.add(new File([blob], "one.zip")); const file = document.getElementById("capture"); file.files = given.files; file.dispatchEvent(new Event("change")); }); void 0');
  await until('document.body.dataset.file === "session" && document.body.dataset.busy === undefined', 'the file was not opened');
  assert.equal(await hidden('tab-memory'), false);
  await click('#tab-memory');
  assert.deepEqual([await hidden('live-found'), await hidden('live-form'), await hidden('read'), await hidden('memory-views')], [false, true, true, true]);
  assert.equal(await run('document.getElementById("live-found").innerHTML'), before, 'the file shows something else');
  await run('document.getElementById("live-as").value = "unsigned"; document.getElementById("live-as").dispatchEvent(new Event("change"))');
  assert.match(await variable(0), /4,294,967,2950$/);
  await shoot('variables-file', false);
});
