// Makes the pictures of the README and of images/README.md from the real page. It needs Chrome and
// ImageMagick. `traffic` plays back what was recorded on an ESP32-C5, and `gallery` opens the sessions
// in web/samples/. `crash` needs an ESP32-C5 with tools/demo-app on it, after its command `station`.
//
//   node tools/demo.js traffic images/traffic.gif
//   node tools/demo.js crash images/crash.gif demo_app.elf
//   node tools/demo.js gallery images
'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const [scene, output, elf] = process.argv.slice(2);
process.argv.length = 2; // The driver of Chrome takes the next one as a folder for screenshots.
const drive = require('../tests/chrome.js');
const place = require('../tests/esp/place.js');
const { createServer } = require('../server/server.js');

const [width, height, strip] = [1440, 960, 60]; // The strip under the page is for the words.
const server = createServer({ key: 'demo', ...(scene === 'traffic' && { place: place(path.join(drive.profile, 'esp')) }) });
const sample = (name) => path.join(__dirname, '..', 'web', 'samples', name);
const wait = (time) => new Promise((resolve) => { setTimeout(resolve, time); });

// What OpenOCD printed when no board was there.
const failed = `Open On-Chip Debugger v0.12.0-esp32-20261216 (2026-12-16-21:53)
Debug: 194 8 target.c:1618 handle_target_init_command(): Initializing targets...
Debug: 195 8 riscv.c:694 riscv_init_target(): [esp32c5] riscv_init_target()
Debug: 196 8 semihosting_common.c:111 semihosting_common_init():
Error: 197 14 esp_usb_jtag.c:632 esp_usb_jtag_init(): esp_usb_jtag: could not find or open device!
Debug: 198 14 command.c:464 jim_exec_command(): Command 'init' failed with error code -4
`;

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
  const quiet = async (find) => {
    await run(`${find}.click()`);
    await free();
  };
  const load = async (file, input = '#capture') => {
    const { root } = await send('DOM.getDocument');
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: input });
    await send('DOM.setFileInputFiles', { nodeId, files: [path.resolve(file)] });
    await wait(1000);
    await free();
  };
  // Only the rows in sight are drawn, so a row further down needs some scrolling first.
  const reveal = async (id, find) => {
    for (let top = 0; !await run(`Boolean(${find})`); top += 200) {
      if (!await run(`(() => { const one = document.getElementById('${id}'); one.scrollTop = ${top}; return one.scrollTop + 200 > ${top}; })()`)) throw new Error(`no row for ${find}`);
      await wait(60);
    }
  };
  // Scrolls so that this element is `above` pixels below the top, with the pointer out of the way.
  const scroll = async (id, find, above = 12) => {
    const [from, to] = await run(`(() => { const one = document.getElementById('${id}'); return [one.scrollTop, one.scrollTop + ${find}.getBoundingClientRect().top - one.getBoundingClientRect().top - ${above}]; })()`);
    pointer.x = width * 0.85;
    await put();
    for (let part = 1; part <= 6; ++part) {
      await run(`document.getElementById('${id}').scrollTop = ${from + (to - from) * part / 6}`);
      await frame(6);
    }
  };
  // A still picture of one part of the page.
  const still = async (name, part = '.more') => {
    await wait(200);
    const clip = await run(`(() => { const { x, y, width, height } = ${one(part)}.getBoundingClientRect(); return { x, y, width, height, scale: 1.5 }; })()`);
    const { data } = await send('Page.captureScreenshot', { format: 'png', clip });
    execFileSync('magick', ['png:-', '+dither', '-colors', '128', path.join(output, `${name}.png`)], { input: Buffer.from(data, 'base64') });
  };

  const scenes = {
    async traffic() {
      await quiet(one('#find'));
      await quiet(one('[data-board]'));
      await quiet(one('#fold'));
      await click(one('[data-do=halt]'));
      await say('One single step. What does the debugger really do?');
      await frame(100);
      await click(one('[data-do=step]'));
      await say('The timeline shows all of it, from the purpose down to USB OUT and USB IN');
      await frame(300);
      await run('document.getElementById("lanes").focus()');
      for (let times = 0; times < 6; ++times) {
        await press('+');
        await frame(25);
      }
      await say('Go from one USB transfer to the next, and see what it carried');
      await quiet(one('#jtag-detail'));
      for (let times = 0; times < 8; ++times) {
        await press('ArrowRight');
        await frame(45);
      }
      await frame(150);
      await click(one('[data-zoom=all]'));
      await say('Open a step to see each JTAG command and what its bits mean');
      const step = row('#tree .leaf.step', '/request hart resume/');
      await reveal('tree', step);
      await click(step);
      await click(row('#tree .leaf.access', '/write.*dmcontrol/'));
      await frame(350);
      await say('Down to every bit on the wire');
      await click(one('#jtag-signals'));
      await run('document.getElementById("wave").focus()');
      for (let times = 0; times < 20; ++times) {
        await press('ArrowRight');
        await frame(9);
      }
      await frame(200);
      await say('And where the time went');
      await click(one('#jtag-cost'));
      await frame(350);
    },
    async crash() {
      await quiet(one('#find'));
      await quiet(one('[data-board]'));
      await load(elf, '#file');
      await quiet(one('#fold'));
      await say('This app crashes. Run it with the debugger attached');
      await frame(150);
      await click(one('[data-do="reset run"]'));
      await until('/The app crashed/.test(document.getElementById("happened").textContent) && document.body.dataset.busy === undefined', 'the app did not crash');
      await say('It crashed in free(), but the mistake is elsewhere');
      await frame(300);
      await click(one('#tab-memory'));
      await click(one('[data-memory=heap]'));
      await click(one('#heap-read'));
      await say('The heap at that moment, block by block. One of them is damaged');
      await scroll('memory', row('#heap-found *', '/^The size of a block at/'), 150);
      await frame(400);
      await click(one('#heap-damage'));
      await say('A text was longer than its block, and went over the header of the next one');
      await frame(400);
      await click(one('[data-heap]'));
      await say('This is the block. It ends in the middle of the text');
      await frame(400);
      await click(one('#tab-crash'));
      await say('One click finds the code that did it. The chip runs the app again');
      await move(one('[data-writer]'));
      await run(`${one('[data-writer]')}.click()`);
      await frame(150);
      await until('/Corrupting write by/.test(document.getElementById("crash-found").textContent) && document.body.dataset.busy === undefined', 'the line was not found');
      await say('A name that is too long for its 16 bytes');
      await move(row('#crash mark', '/while/'));
      await frame(500);
      await quiet(one('#close'));
    },
    async gallery() {
      const files = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-demo-'));
      await run('for (const id of ["demo-says", "demo-ring", "demo-pointer"]) document.getElementById(id).remove(); document.body.style.setProperty("height", "100vh", "important")');
      await size(width, 860);
      await load(sample('esp32c5-session.zip'));
      await quiet(one('#fold'));
      const views = [['memory', 'memory=live', 'variables'], ['memory', 'memory=changes', 'changes'], ['memory', 'memory=heap', 'heap'], ['trace', 'trace=calls', 'trace'], ['trace', 'trace=hot', 'source-hotspots'], ['trace', 'trace=flame', 'flame-graph'], ['cache', 'cache=counters', 'cache'], ['cache', 'cache=spots', 'hotspots']];
      for (const [tab, view, name] of views) {
        await quiet(one(`#tab-${tab}`));
        await quiet(one(`[data-${view}]`));
        if (name === 'heap') await quiet(row('.heap-owners button', '/^s_queue$/'));
        // The end of the trace is the stop itself, so the picture shows the app before it.
        if (name === 'trace') await run(`(() => { const one = document.getElementById('trace-text'); const lines = one.textContent.split('\\n'); one.parentElement.scrollTop = one.scrollHeight * (lines.findLastIndex((line) => line.includes('weigh')) - 12) / lines.length; })()`);
        await still(name);
      }
      await quiet(one('#close'));
      await size(1000, 860);
      await load(sample('heap-crash.zip'));
      for (const [words, name] of [['Confirmed Heap corruption', 'heap-damage'], ['Queues, semaphores', 'objects'], ['Task stack usage', 'stacks']]) {
        const part = row('#crash details.reason', `/^${words}/`);
        await run(`(() => { ${part}.open = true; ${part}.scrollIntoView(); ${part}.id = 'demo-${name}'; })()`);
        await still(name, `#demo-${name}`);
      }
      await quiet(one('#close'));
      await size(1000, 1500);
      const log = path.join(files, 'openocd.log');
      fs.writeFileSync(log, failed);
      await load(log);
      await still('log', '#log-reasons');
      fs.rmSync(files, { recursive: true });
    },
  };

  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  await size(width, height);
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await visit(`http://127.0.0.1:${server.address().port}/#key=demo`);
  await run(stage);
  await put();
  await scenes[scene]();
  if (frames.length === 0) {
    fs.rmSync(folder, { recursive: true });
    return;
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
