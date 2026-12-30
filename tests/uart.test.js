// Checks how the server reads a serial port. A named pipe stands for the port.
'use strict';
const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../server/server.js');

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'esp-debug-lab-uart-'));
const speeds = [];
let app;
const server = createServer({ key: 'test', serial: { folder, prepare: async (port, speed) => {
  if (speed === 300) throw new Error('not this speed');
  speeds.push(speed);
  // Like stty, which gets the port as its input. After that, a read of the port waits.
  execFileSync('true', { stdio: [port, 'ignore', 'ignore'] });
} } });
let base;
const ask = (name, value, options) => fetch(`${base}/api/uart/${name}`, { method: 'POST', headers: { Origin: base, 'X-Lab-Key': 'test' }, body: JSON.stringify(value), ...options });

before(async () => {
  execFileSync('mkfifo', [path.join(folder, 'cu.usbtest')]);
  fs.writeFileSync(path.join(folder, 'cu.Bluetooth'), '');
  app = fs.openSync(path.join(folder, 'cu.usbtest'), fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  server.closeAllConnections();
  fs.closeSync(app);
  fs.rmSync(folder, { recursive: true });
});

// The next pieces that came, joined, until the text has the wanted end.
async function hear(reader, wanted) {
  let said = '';
  const parts = [];
  while (!parts.some((one) => one.end) && !parts.map((one) => one.text).join('').endsWith(wanted)) {
    const { done, value } = await reader.read();
    if (done) break;
    said += Buffer.from(value).toString();
    const all = said.split('\n');
    said = all.pop();
    parts.push(...all.map((one) => JSON.parse(one)));
  }
  return parts;
}

test('a port is read as long as somebody listens', async () => {
  assert.deepEqual(await (await ask('ports', {})).json(), { ports: ['cu.usbtest'] });
  fs.writeSync(app, 'came before');
  const stop = new AbortController();
  const response = await ask('listen', { port: 'cu.usbtest', speed: 115200 }, { signal: stop.signal });
  assert.equal(response.status, 200);
  assert.deepEqual(speeds, [115200]);
  const reader = response.body.getReader();
  const start = Date.now();
  // One letter comes in two halves.
  const text = Buffer.from('größer\r\n');
  fs.writeSync(app, text.subarray(0, 3));
  await new Promise((resolve) => { setTimeout(resolve, 60); });
  fs.writeSync(app, text.subarray(3));
  const parts = await hear(reader, '\n');
  assert.equal(parts.map((one) => one.text).join(''), 'größer\r\n');
  assert.ok(parts.every((one) => one.t >= start - 5 && one.t <= Date.now()));

  // The pipe gives back what was sent to the app.
  assert.equal((await ask('send', { port: 'cu.usbtest', text: 'hello größe' })).status, 200);
  assert.equal((await hear(reader, '\n')).map((one) => one.text).join(''), 'hello größe\n');
  for (const [port, text] of [['cu.other', 'x'], ['cu.usbtest', 'two\nlines'], ['cu.usbtest', 7], ['cu.usbtest', 'x'.repeat(1001)]]) assert.equal((await ask('send', { port, text })).status, 400);

  // A second page takes the port over, and the first one hears why.
  const next = await ask('listen', { port: 'cu.usbtest', speed: 9600 });
  assert.match((await hear(reader, 'never')).at(-1).end, /Another page/);
  const second = next.body.getReader();
  fs.writeSync(app, 'x\n');
  assert.equal((await hear(second, '\n'))[0].text, 'x\n');
  await second.cancel();
  stop.abort();
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.match((await (await ask('send', { port: 'cu.usbtest', text: 'x' })).json()).error, /Open this port/);
});

test('the newest page gets the port, and a page that does not read holds nothing up', async () => {
  const stop = new AbortController();
  const answers = await Promise.all([1, 2, 3].map(() => ask('listen', { port: 'cu.usbtest', speed: 115200 }, { signal: stop.signal })));
  // One that comes too late is refused, and one that had the port already loses it.
  for (const one of answers.slice(0, 2)) assert.match(await one.text(), /Another page listens to this port now/);
  assert.equal(answers[2].status, 200);
  // Far more than the connection takes. The pipe stays full, as nobody reads the text.
  const much = Buffer.alloc(8192, 'x');
  let taken = 0;
  let full = 0;
  while (full < 20 && taken < 64 << 20) {
    try {
      taken += fs.writeSync(app, much);
      full = 0;
    } catch {
      full++;
      await new Promise((resolve) => { setTimeout(resolve, 20); });
    }
  }
  assert.ok(taken < 64 << 20, 'the server takes text without end');
  stop.abort();
});

test('the server can close while somebody listens', async () => {
  const other = createServer({ key: 'test', serial: { folder, prepare: async () => {} } });
  await new Promise((resolve) => { other.listen(0, '127.0.0.1', resolve); });
  const place = `http://127.0.0.1:${other.address().port}`;
  const response = await fetch(`${place}/api/uart/listen`, { method: 'POST', headers: { Origin: place, 'X-Lab-Key': 'test' }, body: JSON.stringify({ port: 'cu.usbtest', speed: 9600 }) });
  await new Promise((resolve) => { other.close(resolve); });
  await response.text();
});

test('only a serial port at a sound speed is opened', async () => {
  for (const [port, speed, reason] of [['cu.Bluetooth', 115200, /no longer there/], ['../cu.usbtest', 115200, /no longer there/], ['cu.usbtest', '115200', /speed/], ['cu.usbtest', 5000000, /speed/], ['cu.usbtest', 300, /not this speed/]]) {
    const response = await ask('listen', { port, speed });
    assert.ok(!response.ok);
    assert.match((await response.json()).error, reason);
  }
  assert.equal((await ask('ports', {}, { headers: { Origin: 'http://example.com' } })).status, 403);
});
