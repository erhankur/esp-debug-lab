// Drives the installed Chrome with real key presses for the tests. It uses a temporary
// profile and needs no package. The first argument names a folder for screenshots.
'use strict';
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const shots = process.argv[2];
const chromePath = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'esp-debug-lab-chrome-'));
const chrome = spawn(chromePath, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--no-first-run', '--disable-gpu', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });

const connect = () => new Promise((resolve, reject) => {
  const limit = setTimeout(() => reject(new Error('Chrome did not start in 20 s')), 20000);
  let text = '';
  chrome.stderr.on('data', (data) => {
    text += data;
    const found = /DevTools listening on ws:\/\/([^/]+)/.exec(text);
    if (found) {
      clearTimeout(limit);
      resolve(found[1]);
    }
  });
});

async function start() {
  const host = await connect();
  const target = (await (await fetch(`http://${host}/json`)).json()).find((one) => one.type === 'page');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => socket.addEventListener('open', resolve));
  let id = 0;
  const waiting = new Map();
  const errors = [];
  let loaded = () => {};
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) waiting.get(message.id)(message);
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description);
    if (message.method === 'Page.loadEventFired') loaded();
  });
  // Without this a check would wait for ever if Chrome quits.
  socket.addEventListener('close', () => { for (const answer of waiting.values()) answer({ error: { message: 'got no answer, since Chrome has quit' } }); });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) throw new Error('Chrome has quit');
    waiting.set(++id, (message) => (message.error ? reject(new Error(`${method} ${message.error.message}`)) : resolve(message.result)));
    socket.send(JSON.stringify({ id, method, params }));
  });
  const run = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception.description);
    return result.value;
  };
  const press = async (key) => {
    const text = key.length === 1 ? key : key === 'Enter' ? '\r' : undefined;
    const codes = { Tab: 9, Enter: 13, Escape: 27, Home: 36, ArrowLeft: 37, ArrowRight: 39 };
    const windowsVirtualKeyCode = codes[key] ?? key.toUpperCase().charCodeAt(0);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, text, windowsVirtualKeyCode });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode });
  };
  const size = (width, height = 900) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
  const visit = async (url) => {
    const ready = new Promise((resolve) => { loaded = resolve; });
    await send('Page.navigate', { url });
    await ready;
  };
  const until = async (expression, what) => {
    const limit = Date.now() + 15000;
    while (!await run(expression)) {
      if (Date.now() > limit) throw new Error(`${what}. The page says "${await run('document.getElementById("problem").textContent')}"`);
      await new Promise((resolve) => { setTimeout(resolve, 20); });
    }
  };
  const shoot = async (name, whole = true) => {
    if (!shots) return;
    const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: whole });
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
  };
  await send('Page.enable');
  await send('Runtime.enable');
  return { errors, send, run, press, size, visit, until, shoot };
}

// Runs the checks in one page and ends Chrome and the server afterwards.
module.exports = (server, name, checks) => start().then(async (page) => {
  await checks(page);
  assert.deepEqual(page.errors, []);
  console.log(`${name} checks passed`);
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  server.close();
  server.closeAllConnections();
  // Parts of Chrome can still write for a moment, so what they add is removed again. The retries of rmSync in Node 22 do not do that.
  const clean = (tries) => {
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch (error) {
      if (tries === 0) throw error;
      setTimeout(clean, 200, tries - 1);
    }
  };
  chrome.once('exit', () => clean(25));
  chrome.kill();
  // The updater that Chrome can start keeps this open for minutes, and Node would wait for it.
  chrome.stderr.destroy();
});
module.exports.profile = profile;
