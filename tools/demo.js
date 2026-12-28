// Makes the moving pictures of the README from the real page. It needs Chrome and ImageMagick.
//
//   node tools/demo.js traffic|log OUTPUT.gif [openocd.log]
//   node tools/demo.js crash|profile|cache|variables|hotspots OUTPUT.gif demo_app.elf PORT
//
// `traffic` plays back what was recorded on an ESP32-C5 and `log` opens a log. The others need an
// ESP32-C5 with tools/demo-app on it, and PORT is its serial port, such as cu.usbserial-10.
'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const [scene, output, given, port] = process.argv.slice(2);
process.argv.length = 2; // The driver of Chrome takes the next one as a folder for screenshots.
const drive = require('../tests/chrome.js');
const place = require('../tests/esp/place.js');
const { createServer } = require('../server/server.js');

const [width, height, strip] = [1440, 960, 60]; // The strip under the page is for the words.
const server = createServer({ key: 'demo', ...(scene === 'traffic' && { place: place(path.join(drive.profile, 'esp')) }) });
const wait = (time) => new Promise((resolve) => { setTimeout(resolve, time); });

// A pointer, a ring for each click, and a line that says what is going on.
const stage = `{
  const style = document.createElement('style');
  style.textContent = \`
    #demo-pointer { position: fixed; z-index: 99; left: 0; top: 0; pointer-events: none; }
    #demo-ring { position: fixed; z-index: 98; width: 34px; height: 34px; margin: -17px; border: 4px solid #ff5a3c; border-radius: 50%; pointer-events: none; visibility: hidden; }
    #demo-says { position: fixed; z-index: 97; bottom: 0; left: 0; right: 0; height: ${strip}px; text-align: center; background: #e8362d; color: #fff; font: 600 28px/${strip}px "Avenir Next", system-ui, sans-serif; white-space: nowrap; pointer-events: none; }
    body { height: calc(100vh - ${strip}px) !important; }
    * { transition: none !important; animation: none !important; caret-color: transparent !important; }\`;
  document.head.append(style);
  document.body.insertAdjacentHTML('beforeend', '<div id="demo-says"></div><div id="demo-ring"></div><svg id="demo-pointer" width="26" height="32" viewBox="0 0 26 32"><path d="M2 2v23l6-5 4 9 4-2-4-9h8z" fill="#111" stroke="#fff" stroke-width="2"/></svg>');
}`;

drive(server, 'demo', async ({ send, run, press, size, visit, until }) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-demo-'));
  const frames = [];
  const pointer = { x: width * 0.6, y: height * 0.6 };
  // One picture that stands for some hundredths of a second.
  const frame = async (time) => {
    const own = await run(`document.body.innerText.split('\\n').find((line) => line.includes(${JSON.stringify(os.homedir())}))`);
    if (own) throw new Error(`the page shows a folder of this user in "${own}"`);
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    const last = frames.at(-1);
    if (last?.data === data) {
      last.time += time;
      return;
    }
    const file = path.join(folder, `${String(frames.length).padStart(4, '0')}.png`);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    frames.push({ file, time, data });
  };
  // Pictures of something that moves by itself, in its own time.
  const film = async (time, each = 500) => {
    const end = Date.now() + time;
    while (Date.now() < end) {
      const begin = Date.now();
      await frame(each / 10);
      await wait(Math.max(0, each - (Date.now() - begin)));
    }
  };
  const put = () => run(`document.getElementById('demo-pointer').style.transform = 'translate(${pointer.x}px, ${pointer.y}px)'`);
  const say = (text) => run(`document.getElementById('demo-says').textContent = ${JSON.stringify(text)}`);
  const one = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  const row = (kind, pattern) => `[...document.querySelectorAll('${kind}')].find((one) => ${pattern}.test(one.textContent))`;
  // `find` is an expression that gives an element.
  const move = async (find) => {
    const to = await run(`(() => { const one = ${find}; one.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const box = one.getBoundingClientRect(); return { x: box.left + Math.min(box.width / 2, 120), y: box.top + box.height / 2 }; })()`);
    const from = { ...pointer };
    for (let part = 1; part <= 5; ++part) {
      const share = (1 - Math.cos(Math.PI * part / 5)) / 2;
      pointer.x = Math.round(from.x + (to.x - from.x) * share);
      pointer.y = Math.round(from.y + (to.y - from.y) * share);
      await put();
      await frame(5);
    }
  };
  const ring = (on) => run(`Object.assign(document.getElementById('demo-ring').style, { left: '${pointer.x}px', top: '${pointer.y}px', visibility: '${on ? 'visible' : 'hidden'}' })`);
  const free = async (limit = 60000) => {
    for (const end = Date.now() + limit; await run('document.body.dataset.busy !== undefined'); await wait(50)) if (Date.now() > end) throw new Error('the page stayed busy');
  };
  const click = async (find) => {
    await move(find);
    await ring(true);
    await frame(12);
    await run(`${find}.click()`);
    await free();
    await ring(false);
    await run('document.activeElement.blur()');
    await frame(20);
  };
  const quiet = async (selector) => {
    await run(`${one(selector)}.click()`);
    await free();
  };
  const load = async (id, file) => {
    const { root } = await send('DOM.getDocument');
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: `#${id}` });
    await send('DOM.setFileInputFiles', { nodeId, files: [path.resolve(file)] });
    await wait(500);
    await free();
  };
  const tell = (text) => run(`document.getElementById('say-line').value = ${JSON.stringify(text)}; document.getElementById('say').requestSubmit()`);
  const connect = async () => {
    await quiet('#find');
    await quiet('[data-board]');
  };
  // A session with the demo app, whose UART console is open.
  const begin = async () => {
    await connect();
    await load('file', given);
    await quiet('[data-view=uart]');
    await until('document.getElementById("uart-port").options.length > 0', 'no port is listed');
    await run(`{ const list = document.getElementById('uart-port'); list.value = ${JSON.stringify(port)}; list.dispatchEvent(new Event('change')); }`);
    await quiet('#uart-listen');
    await quiet('[data-do="reset run"]');
    await until('/demo: ready/.test(document.getElementById("uart-lines").textContent)', 'the demo app did not start');
    await quiet('#uart-clear');
  };

  const scenes = {
    async traffic() {
      await run('document.getElementById("find").click()');
      await free();
      await say('Plug in a board and pick it');
      await frame(100);
      await click(one('[data-board]'));
      await click(one('[data-do=halt]'));
      await say('One single step. What does the debugger really do?');
      await frame(100);
      await click(one('[data-do=step]'));
      await frame(60);
      await click(one('[data-do=step]'));
      await say('It names what the time was spent on');
      await click(one('#jtag-cost'));
      await frame(300);
      await say('Open a step to see each JTAG access and its fields');
      await click(one('#jtag-detail'));
      await click(row('#tree .leaf.step', '/ask the hart to run/'));
      await click(row('#tree .leaf.access', '/write.*dmcontrol/'));
      await frame(200);
      await say('Down to every bit on the wire');
      await click(one('#jtag-signals'));
      await run('document.getElementById("wave").focus()');
      for (let times = 0; times < 24; ++times) {
        await press('ArrowRight');
        await frame(9);
      }
      await frame(250);
    },
    async log() {
      await say('OpenOCD failed? Open its log');
      await frame(150);
      await move('document.getElementById("capture").closest("label")');
      await ring(true);
      await frame(20);
      await load('capture', given);
      await ring(false);
      await say('What went wrong, in plain words');
      await frame(400);
      await say('Possible causes, and what to try');
      for (let times = 0; times < 6; ++times) {
        await run('document.getElementById("log-reasons").scrollBy(0, 45)');
        await frame(12);
      }
      await frame(300);
      await say('And the line that says it');
      await run('document.getElementById("log-reasons").scrollTop = 0');
      await click(one('#log-reasons .bad [data-reason]'));
      await frame(300);
    },
    async crash() {
      await begin();
      await say('The app runs. Tell it to crash');
      await frame(150);
      await move(one('#say-line'));
      for (const part of ['cr', 'cras', 'crash']) {
        await run(`document.getElementById('say-line').value = '${part}'`);
        await frame(15);
      }
      await tell('crash');
      await until('/halted/i.test(document.getElementById("status").textContent)', 'the app did not halt');
      await frame(150);
      await say('One click explains it');
      await click(one('#tab-crash'));
      await click(one('#crash-now'));
      await until('document.getElementById("crash-found").textContent !== ""', 'there is no explanation');
      await say('The reason, the line and the calls that led there');
      await frame(450);
      for (let times = 0; times < 5; ++times) {
        await run('document.getElementById("crash").scrollBy(0, 40)');
        await frame(15);
      }
      await frame(350);
    },
    async profile() {
      await begin();
      await tell('measure');
      await wait(500);
      await say('Where does the running app spend its instructions?');
      await frame(150);
      await click(one('#tab-trace'));
      await frame(60);
      await move(one('#trace-profile'));
      await run('document.getElementById("trace-profile").click()');
      await say('20 short hardware traces, no change to the code');
      while (await run('document.body.dataset.busy !== undefined || !document.getElementById("trace-cancel").hidden')) {
        await frame(20);
        await wait(300);
      }
      await say('The hot lines');
      await click(one('[data-trace=hot]'));
      await frame(300);
      await say('And the flame graph');
      await click(one('[data-trace=flame]'));
      await frame(350);
    },
    async cache() {
      await begin();
      await tell('small');
      await say('Does the running app find its data in the cache?');
      await frame(150);
      await click(one('#tab-cache'));
      await frame(60);
      await click(one('#cache-start'));
      await say('It reads 8 KB again and again. Nearly every read hits');
      await film(6000);
      await say('Now 512 KB, which does not fit');
      await tell('large');
      await film(6000);
      await say('And back to 8 KB');
      await tell('small');
      await film(5000);
      await quiet('#cache-stop');
      await frame(250);
      await tell('stop');
    },
    async variables() {
      await begin();
      await say('A queue in the running app. Does it overflow?');
      await frame(150);
      await click(one('#tab-memory'));
      await click(one('[data-memory=live]'));
      await move(one('#live-names'));
      for (const part of ['demo_queue', 'demo_queue_depth', 'demo_queue_depth demo_dropped', 'demo_queue_depth demo_dropped_samples']) {
        await run(`document.getElementById('live-names').value = '${part}'`);
        await frame(20);
      }
      await click(one('#live-form button'));
      await say('Read ten times a second. The app is not halted');
      await tell('queue');
      await film(5000);
      await say('Now the consumer is too slow, and the queue fills up');
      await film(1500);
      await say('It is full, and samples are lost');
      await film(3700);
      await say('The consumer catches up');
      await film(5500);
      await quiet('#live-stop');
      await say('It filled up for more than a second before the first loss');
      await frame(400);
    },
    async hotspots() {
      await begin();
      await tell('busy');
      await wait(500);
      await say('The cache misses. Which function is behind it?');
      await frame(150);
      await click(one('#tab-cache'));
      await click(one('[data-cache=spots]'));
      await frame(60);
      await move(one('#spots-find'));
      await run('document.getElementById("spots-find").click()');
      await say('60 short traces with the cache counters, shown faster');
      const searching = () => run('document.body.dataset.busy !== undefined || !document.getElementById("spots-cancel").hidden');
      const listed = () => run('document.querySelector("#spots-found tbody tr") !== null');
      while (await searching() && !await listed()) {
        await frame(15);
        await wait(700);
      }
      if (!await listed()) throw new Error('no suspect was found');
      await say('The suspects. Now their calls are counted');
      while (await searching()) {
        await frame(50);
        await wait(300);
      }
      const [first, fills] = await run('[...document.querySelectorAll("#spots-found tbody tr:first-child td")].slice(0, 2).map((one) => one.textContent)');
      await say(`${first} costs ${fills} line fills in each call`);
      await frame(400);
      await say('One click shows its code');
      await click(one('#spots-found tbody button'));
      await until('document.getElementById("listing").textContent.includes("from Hotspots")', 'there is no code');
      await frame(400);
      await tell('stop');
    },
  };

  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  await size(width, height);
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await visit(`http://127.0.0.1:${server.address().port}/#key=demo`);
  await run(stage);
  await put();
  try {
    await scenes[scene]();
  } catch (error) {
    console.error(await run('document.body.innerText'));
    throw error;
  } finally {
    // The chip is left running and OpenOCD is ended.
    if (await run('!document.getElementById("session").hidden && document.getElementById("close").textContent === "End session"')) {
      await quiet('[data-do="reset run"]');
      await quiet('#close');
    }
  }
  // All pictures share one palette. So a part that did not change has the same colours in
  // the next picture, and only the rest is stored.
  const palette = path.join(folder, 'palette.png');
  const some = frames.filter((_, index) => index % Math.ceil(frames.length / 10) === 0).map(({ file }) => file);
  execFileSync('magick', [...some, '-append', '+dither', '-colors', '128', '-unique-colors', palette]);
  const pictures = frames.flatMap(({ file, time }) => ['-delay', String(Math.round(time)), file]);
  execFileSync('magick', [...pictures, '+dither', '-remap', palette, '-loop', '0', '-layers', 'OptimizeFrame', output]);
  fs.rmSync(folder, { recursive: true });
  console.log(`${frames.length} pictures, ${(frames.reduce((sum, { time }) => sum + time, 0) / 100).toFixed(1)} s, ${Math.round(fs.statSync(output).size / 1024)} KB`);
});
