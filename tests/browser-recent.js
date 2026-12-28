// Opens files again from the list of earlier ones, in the installed Chrome. Run with
// `node tests/browser-recent.js [folder for screenshots]`. The file window of the system
// cannot be driven from here, so its place is taken by files in Chrome's own storage. Their
// references are of the same kind.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const drive = require('./chrome.js');
const { createServer } = require('../server/server.js');

const server = createServer();
const bytes = (...place) => fs.readFileSync(path.join(__dirname, '..', ...place)).toString('base64');

drive(server, 'Recent file', async ({ send, run, press, size, visit, until, shoot }) => {
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const home = `http://127.0.0.1:${server.address().port}/`;
  const wait = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression: `(async () => { ${expression} })()`, awaitPromise: true, returnByValue: true });
    assert.equal(exceptionDetails, undefined, exceptionDetails?.exception.description);
    return result.value;
  };
  const text = (id) => run(`document.getElementById('${id}').textContent`);
  const click = (selector) => send('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)}).click()`, userGesture: true });
  const names = () => run('[...document.querySelectorAll(".recent:popover-open [data-recent] b")].map((one) => one.textContent).join()');
  const listed = () => until('document.querySelector(".recent:popover-open")', 'the list did not open');
  const make = (name, content) => wait(`const folder = await navigator.storage.getDirectory(); const file = await folder.getFileHandle(${JSON.stringify(name)}, { create: true });
    const out = await file.createWritable(); await out.write(Uint8Array.from(atob('${content}'), (one) => one.charCodeAt(0))); await out.close();`);
  // The next file window gives this file. Without a name the reader closes it.
  const choose = (name = null) => run(`window.asked = 0; window.showOpenFilePicker = async () => { ++window.asked; ${name === null ? 'throw new DOMException("closed", "AbortError")' : `return [await (await navigator.storage.getDirectory()).getFileHandle(${JSON.stringify(name)})]`}; }`);
  await size(1440);
  await visit(home);
  for (const name of ['halt', 'failed-in']) await make(`${name}.oujt`, bytes('tests', 'esp', 'captures', `${name}.oujt`));
  await make('a<b>.oujt', bytes('tests', 'esp', 'captures', 'split-repeat.oujt'));
  await make('wrong.oujt', Buffer.from('no recording at all').toString('base64'));
  const recording = async (name) => until(`document.getElementById('name').textContent === ${JSON.stringify(name)} && document.body.dataset.busy === undefined`, `${name} did not open`);

  // Without earlier files the button leads to the file window at once.
  await choose();
  await click('#capture');
  await until('window.asked === 1', 'the file window did not open');
  assert.equal(await run('document.querySelector(".recent:popover-open")'), null);
  assert.equal(await text('problem'), '', 'a closed window is no error');
  await choose('halt.oujt');
  await click('#capture');
  await recording('halt.oujt');

  // From then on it shows them, the newest first and each once.
  for (const name of ['failed-in.oujt', 'a<b>.oujt', 'halt.oujt']) {
    await choose(name);
    await click('#more');
    await listed();
    await click('.recent:popover-open [data-browse]');
    await recording(name);
  }
  await click('#more');
  await listed();
  assert.equal(await names(), 'halt.oujt,a<b>.oujt,failed-in.oujt');
  assert.match(await run('document.querySelector(".recent:popover-open").textContent'), /1\.6 KB, today \d\d:\d\d/);
  await shoot('recent-more', false);
  await press('Escape');
  assert.equal(await run('document.querySelector(".recent:popover-open")'), null, 'Escape closes the list');

  // It is still there after the page was left, and opens a file without the file window.
  await visit(home);
  await choose();
  await click('#capture');
  await listed();
  await shoot('recent-start', false);
  assert.equal(await run('document.activeElement.textContent.startsWith("halt.oujt")'), true, 'the newest one has the focus');
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', windowsVirtualKeyCode: 40 });
  await press('Enter');
  await recording('a<b>.oujt');
  assert.equal(await run('window.asked'), 0);
  assert.equal(await text('problem'), '');

  // What is no recording is refused and not kept. A deleted file leaves the list.
  await choose('wrong.oujt');
  await click('#more');
  await listed();
  await click('.recent:popover-open [data-browse]');
  await until('/no recording and no log/.test(document.getElementById("problem").textContent)', 'a wrong file was not refused');
  await wait('await (await navigator.storage.getDirectory()).removeEntry("failed-in.oujt");');
  await click('#more');
  await listed();
  assert.equal(await names(), 'a<b>.oujt,halt.oujt,failed-in.oujt');
  await click('.recent:popover-open [data-recent="2"]');
  await until('/failed-in\\.oujt is no longer where it was/.test(document.getElementById("problem").textContent)', 'the page does not say that the file is gone');
  await click('#more');
  await listed();
  assert.equal(await names(), 'a<b>.oujt,halt.oujt');
  // Without permission nothing opens, and the file stays in the list.
  await run('FileSystemHandle.prototype.queryPermission = async () => "prompt"; FileSystemHandle.prototype.requestPermission = async () => "denied"');
  await click('.recent:popover-open [data-recent="1"]');
  await until('/may not read halt\\.oujt/.test(document.getElementById("problem").textContent)', 'the page does not say that it may not read the file');
  await size(390);
  await click('#more');
  await listed();
  assert.equal(await names(), 'a<b>.oujt,halt.oujt');
  assert.equal(await run('(({ left, right, bottom }) => left >= 0 && right <= innerWidth && bottom <= innerHeight)(document.querySelector(".recent:popover-open").getBoundingClientRect())'), true, 'the list leaves the window');
  await shoot('recent-390', false);
  await press('Escape');
  await size(1440);

  // Where the server found the file, its full path stands below the name.
  await wait(`const base = await new Promise((resolve) => { const request = indexedDB.open('esp-debug-lab', 1); request.onsuccess = () => resolve(request.result); });
    const store = base.transaction('recent', 'readwrite').objectStore('recent');
    await new Promise((resolve) => { store.getAll().onsuccess = ({ target }) => { store.put({ ...target.result[0], place: '/Users/somebody/projects/a <b> rather long folder name/build/application.elf' }).onsuccess = resolve; }; });
    base.close();`);
  await click('#more');
  await listed();
  assert.equal(await run('document.querySelector(".recent:popover-open .place").textContent'), '/Users/somebody/projects/a <b> rather long folder name/build/application.elf');
  assert.equal(await run('document.querySelectorAll(".recent:popover-open .place").length'), 1);
  await shoot('recent-place', false);
  await press('Escape');

  // A cleared list leads to the file window again.
  await click('#more');
  await listed();
  await click('.recent:popover-open [data-forget]');
  await choose();
  await until('!document.querySelector(".recent:popover-open")', 'the list stayed open');
  await new Promise((resolve) => { setTimeout(resolve, 200); });
  await click('#more');
  await until('window.asked === 1', 'a cleared list does not lead to the file window');
});
