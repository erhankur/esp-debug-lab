// The server without a chip. It serves its own page only, and nothing in this project
// depends on another checkout.
'use strict';
const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { readKey } = require('../server/key.js');
const { createServer } = require('../server/server.js');
const { parseListing, readInstructions, readSource } = require('../server/program.js');

const root = path.join(__dirname, '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'esp-debug-lab-test-'));
let server;
let port;
before(async () => {
  server = createServer({ key: 'test' });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
});
after(() => {
  server.close();
  server.closeAllConnections();
  fs.rmSync(work, { recursive: true, force: true });
});

function request(method, url, { body, ...headers } = {}) {
  return new Promise((resolve, reject) => {
    const sent = http.request({ host: '127.0.0.1', port, method, path: url, headers: { origin: `http://127.0.0.1:${port}`, 'x-lab-key': 'test', ...headers } }, (response) => {
      let text = '';
      response.on('data', (part) => { text += part; });
      response.on('end', () => resolve({ status: response.statusCode, text, json: () => JSON.parse(text) }));
    });
    sent.on('error', reject);
    sent.end(body);
  });
}

test('only a page with the key can use a chip', async () => {
  for (const url of ['/api/esp/find', '/api/esp/command', '/api/esp/elf', '/api/esp/close', '/api/uart/ports', '/api/uart/listen']) {
    for (const key of ['', 'tesT', 'test2']) {
      const refused = await request('POST', url, { 'x-lab-key': key, body: '{}' });
      assert.equal(refused.status, 403, url);
      assert.match(refused.json().error, /Open the link/);
    }
  }
  assert.equal((await request('POST', '/api/uart/ports', { body: '{}' })).status, 200);
  assert.notEqual((await request('POST', '/api/instructions', { 'x-lab-key': '', body: '{"words":[1]}' })).status, 403, 'a recording needs no key');
});

test('the key stays the same, and nobody else can read it', () => {
  const folder = path.join(work, 'config', 'esp-debug-lab');
  const file = path.join(folder, 'key');
  const key = readKey(folder);
  assert.match(key, /^[\w-]{32}$/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(readKey(folder), key);
  fs.chmodSync(file, 0o644);
  const next = readKey(folder);
  assert.notEqual(next, key, 'others could have read the old one');
  assert.equal(readKey(folder), next);
  fs.writeFileSync(file, 'short');
  assert.match(readKey(folder), /^[\w-]{32}$/);
  fs.writeFileSync(path.join(work, 'plain'), '');
  assert.match(readKey(path.join(work, 'plain')), /^[\w-]{32}$/, 'the folder cannot be made');
});

test('the server answers only its own page', async () => {
  const start = await request('GET', '/');
  assert.equal(start.status, 200);
  assert.match(start.text, /id="capture"/, 'the first page is the debugger');
  assert.equal((await request('GET', '/', { host: 'evil.example' })).status, 403);
  assert.equal((await request('POST', '/api/instructions', { origin: 'http://evil.example', body: '{}' })).status, 403);
  assert.equal((await request('POST', '/api/instructions', { origin: '', body: '{}' })).status, 403);
  for (const url of ['/../server/server.js', '/%2e%2e/server/server.js', '/..%2fserver%2fserver.js', '/nothing.html', '/%ff']) {
    assert.notEqual((await request('GET', url)).status, 200, url);
  }
  assert.equal((await request('POST', '/api/instructions', { body: 'null' })).status, 400);
  assert.equal((await request('POST', '/api/esp/command', { body: '{"id":"x"}' })).status, 410);
  assert.deepEqual((await request('POST', '/api/instructions', { body: '{"words":[1048691]}' })).json(), { texts: ['ebreak'] });
  for (const words of [[], [-1], [2 ** 32], ['1'], Array(1001).fill(0)]) assert.equal((await request('POST', '/api/instructions', { body: JSON.stringify({ words }) })).status, 400);
});

test('unknown routes are refused', async () => {
  for (const name of ['unknown', 'esp/unknown', 'esp/constructor']) assert.equal((await request('POST', `/api/${name}`, { body: '{}' })).status, 404, name);
});

test('every file that the page and its worker name is served', async () => {
  const page = fs.readFileSync(path.join(root, 'web', 'index.html'), 'utf8');
  const worker = fs.readFileSync(path.join(root, 'web', 'esp-worker.js'), 'utf8');
  const names = [...[...page.matchAll(/(?:src|href)="([^"]+)"/g)].map((one) => one[1]), 'esp-worker.js', ...[...worker.matchAll(/'([\w-]+\.js)'/g)].map((one) => one[1])];
  assert.ok(names.length > 20);
  for (const name of names) assert.equal((await request('GET', `/${name}`)).status, 200, name);
});

test('the program is complete in this folder', () => {
  const files = ['web', 'server', 'tests', 'tests/esp', 'tools'].flatMap((name) => fs.readdirSync(path.join(root, name)).map((one) => path.join(root, name, one)));
  for (const file of files) {
    assert.equal(fs.lstatSync(file).isSymbolicLink(), false, file);
    if (!/^(web|server)/.test(path.relative(root, file)) || fs.statSync(file).isDirectory()) continue;
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /\/(Users|home)\//, file);
    for (const [, name] of text.matchAll(/require\('(\.[^']+)'\)/g)) assert.ok(path.resolve(path.dirname(file), name).startsWith(root + path.sep) && fs.existsSync(path.resolve(path.dirname(file), name)), name);
  }
});

test('the listing keeps the line of each instruction', () => {
  const [one] = parseListing('20000000 <main>:\nmain():\n/a/b/../main.c:12 (discriminator 3)\n20000000:\tff010113          \taddi\tsp,sp,-16\n20000004:\t00008067          \tret\n');
  assert.deepEqual(one.code.map((each) => [each.address, each.text, each.file, each.line]),
    [[0x20000000, 'addi sp,sp,-16', '/a/main.c', 12], [0x20000004, 'ret', '/a/main.c', 12]]);
});

test('single instructions get their names, and what is not certain gets none', async () => {
  const known = { 0xc2202473: 'csrr s0,vlenb', 0x00100073: 'ebreak', 0x00042483: 'lw s1,0(s0)', 0x90024080: 'lw s0,0(s1); ebreak', 0x0080006f: 'j pc+8', 0xfe000ee3: 'beqz zero,pc-4',
    0x24834080: null, 0x00000000: null, 0xffffffff: null };
  const words = Object.keys(known).map(Number);
  assert.deepEqual(await readInstructions(words), words.map((one) => known[one]));
  // Each word is read by itself, whatever stands beside it.
  assert.deepEqual(await readInstructions([0x24834080, 0x00042483]), [null, 'lw s1,0(s0)']);
});

test('only source files are read', async () => {
  const secret = path.join(work, 'id_rsa');
  fs.writeFileSync(secret, 'secret');
  fs.mkdirSync(path.join(work, 'folder.c'));
  for (const file of [secret, path.join(work, 'folder.c'), 'relative.c', path.join(work, 'missing.c')]) {
    const source = await readSource(file);
    assert.ok(source.problem && source.text === undefined, file);
  }
});
