// Serves ESP Debug Lab on this computer only and lets its page talk to Espressif's OpenOCD.
// Start it with `node server/server.js`. It needs no package.
'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createEsp } = require('./esp-routes.js');
const { newKey, readKey, sameKey } = require('./key.js');
const { createUart } = require('./uart.js');
const { readInstructions } = require('./program.js');

const web = path.join(__dirname, '..', 'web');
const maxElf = 32 << 20;
const maxRequest = 1 << 20;
const maxCrash = 32 << 20; // A core dump from the UART console, which keeps at most 20 MB.
const maxWords = 1000;
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.zip': 'application/zip' };

class Refused extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const whole = (value, name, most) => {
  if (!Number.isInteger(value) || value < 0 || value > most) throw new Refused(`${name} is not valid.`);
  return value;
};
const list = (value) => (Array.isArray(value) ? value : []);

function body(request, most) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    request.on('data', (part) => {
      size += part.length;
      if (size <= most) parts.push(part);
    });
    request.on('end', () => (size <= most ? resolve(Buffer.concat(parts)) : reject(new Refused(`The file is larger than ${most >> 20} MB.`, 413))));
    request.on('error', reject);
  });
}

async function json(request, most = maxRequest) {
  try {
    const value = JSON.parse(await body(request, most));
    if (value && typeof value === 'object') return value;
  } catch (error) {
    if (error instanceof Refused) throw error;
  }
  throw new Refused('The request is not valid.');
}

async function answer(request, url, esp) {
  if (request.method !== 'POST') throw new Refused('There is nothing here.', 404);
  if (url.pathname.startsWith('/api/esp/')) {
    const name = url.pathname.slice('/api/esp/'.length);
    const sent = name === 'dump' ? { size: Number(url.searchParams.get('size')), panic: url.searchParams.has('panic'), name: url.searchParams.get('name'), bytes: await body(request, maxCrash + maxElf) } : name === 'elf' ? { id: url.searchParams.get('id'), name: url.searchParams.get('name'), bytes: await body(request, maxElf) } : await json(request, name === 'crash' ? maxCrash : maxRequest);
    const result = await esp.answer(name, sent).catch((error) => { throw Object.assign(new Refused(error.message, error.status), { log: error.log }); });
    if (result) return result;
  }
  if (url.pathname === '/api/instructions') {
    const words = list((await json(request)).words);
    if (words.length === 0 || words.length > maxWords) throw new Refused(`Ask for 1 to ${maxWords} words.`);
    return { texts: await readInstructions(words.map((one) => whole(one, 'A word', 0xffffffff))) };
  }
  throw new Refused('There is nothing here.', 404);
}

function sendFile(response, name) {
  const file = path.join(web, name.endsWith('/') ? `${name}index.html` : name);
  const type = types[path.extname(file)];
  if (!file.startsWith(web + path.sep) || !type || !fs.existsSync(file)) throw new Refused('There is nothing here.', 404);
  response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(fs.readFileSync(file));
}

// Any web page can send a request to a local port. The name in Host stops a page that
// points its own name at this computer, and Origin stops a request from another page.
function checkCaller(request) {
  const { host, origin } = request.headers;
  const port = request.socket.localPort;
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new Refused('Open ESP Debug Lab as 127.0.0.1.', 403);
  if (request.method !== 'GET' && origin !== `http://${host}`) throw new Refused('The request comes from another page.', 403);
}

// Without `key` nobody can use a chip. `place` can name another OpenOCD and `serial` other ports,
// which the tests do.
function createServer({ place, serial, key = newKey() } = {}) {
  const esp = createEsp(place);
  const uart = createUart(serial);
  const server = http.createServer(async (request, response) => {
    try {
      checkCaller(request);
      const url = new URL(request.url, `http://${request.headers.host}`);
      if (!url.pathname.startsWith('/api/')) {
        sendFile(response, decodeURIComponent(url.pathname));
        return;
      }
      if (/^\/api\/(esp|uart)\//.test(url.pathname) && !sameKey(request.headers['x-lab-key'], key)) {
        throw new Refused('Live debugging is not available on this page, because it has no key. Open the link that ESP Debug Lab printed when it was started.', 403);
      }
      // This one goes on as long as the page listens.
      if (request.method === 'POST' && url.pathname === '/api/uart/listen') {
        await uart.listen(await json(request), response);
        return;
      }
      const answered = request.method === 'POST' && url.pathname === '/api/uart/ports' ? { ports: uart.ports() }
        : request.method === 'POST' && url.pathname === '/api/uart/send' ? await uart.send(await json(request)) : await answer(request, url, esp);
      // A page that was closed while it waited can never end the session that it asked for.
      if (response.destroyed && url.pathname === '/api/esp/connect') await esp.answer('close', { id: answered.id });
      const result = JSON.stringify(answered);
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(result);
    } catch (error) {
      if (response.headersSent) return response.destroy();
      response.writeHead(error.status ?? 500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error.message, log: error.log }));
    }
  });
  // The server closes only after the last answer has ended, and a serial port never ends by itself.
  const close = server.close.bind(server);
  server.close = (done) => {
    uart.end();
    return close(done);
  };
  server.on('close', () => esp.end());
  server.finish = () => esp.end();
  return server;
}

module.exports = { createServer };

if (require.main === module) {
  const port = Number(process.env.PORT ?? 8140);
  const key = readKey();
  const server = createServer({ key });
  server.on('error', (error) => {
    console.error(error.code === 'EADDRINUSE' ? `Port ${port} is in use. Set PORT to another one.` : error.message);
    process.exit(1);
  });
  // The session ends in order, so that no breakpoint and no trace stays in the chip. It cannot
  // hold the end back for long, and a second Ctrl+C ends everything at once.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => {
      setTimeout(() => process.exit(1), 8000);
      server.finish().catch(() => {}).finally(() => process.exit());
    });
  }
  server.listen(port, '127.0.0.1', () => console.log(`ESP Debug Lab is at http://127.0.0.1:${server.address().port}/#key=${key}`));
}
