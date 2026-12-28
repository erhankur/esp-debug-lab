// Reads what the app prints on a serial port, and sends lines to it. A port is open only as long as somebody listens
// to it, so another program can have it right after the page is closed.
'use strict';
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const every = 15; // How often a port is looked at, in milliseconds.
const refuse = (message) => Object.assign(new Error(message), { status: 400 });

// `stty` changes the port that it gets as its input. If it opened the port itself, the control
// lines would move once more, and they can reset the chip.
const setSpeed = (port, speed) => new Promise((resolve, reject) => {
  const stty = spawn('stty', ['raw', String(speed), '-echo', 'clocal', '-hupcl'], { stdio: [port, 'ignore', 'ignore'] });
  stty.on('error', () => reject(refuse('ESP Debug Lab needs the program stty to set the speed.')));
  stty.on('exit', (code) => (code === 0 ? resolve() : reject(refuse(`This port cannot run at ${speed} baud.`))));
});

// The name of another program that has the port open, or null. Two would each get only a part
// of the text. Without lsof nobody can say.
const userOf = (file) => new Promise((resolve) => {
  const files = [file, file.replace('/cu.', '/tty.')].filter((one, index, all) => all.indexOf(one) === index && fs.existsSync(one));
  execFile('lsof', ['-w', '-F', 'pc', '--', ...files], { timeout: 5000 }, (error, output) => {
    const others = [...String(output ?? '').matchAll(/^p(\d+)\nc(.*)$/gm)].filter(([, id]) => Number(id) !== process.pid);
    resolve(others[0]?.[2] ?? null);
  });
});

// The tests give another folder and another way to set the speed.
function createUart({ folder = '/dev', prepare = setSpeed } = {}) {
  const open = new Map(); // What ends the listening to each port.
  const writers = new Map(); // What sends bytes to each port that is listened to.
  const last = new Map(); // The newest request for each port. An older one must not end it.
  let closed = false;
  const ports = () => fs.readdirSync(folder).filter((name) => /^(cu\.(usb|wchusb|SLAB)|tty(USB|ACM)\d)/.test(name)).sort();

  // Writes a line of JSON to the response for each piece of text, with the time it came.
  async function listen({ port, speed }, response) {
    if (!ports().includes(port)) throw refuse('This port is no longer there. Connect the board and choose a port again.');
    if (!Number.isInteger(speed) || speed < 300 || speed > 4000000) throw refuse('The speed is not valid.');
    const file = path.join(folder, port);
    const mine = {};
    last.set(port, mine);
    open.get(port)?.('Another page listens to this port now.');
    const user = await userOf(file);
    if (closed || response.destroyed) return;
    if (last.get(port) !== mine) throw refuse('Another page listens to this port now.');
    if (user) throw refuse(`The program ${user} uses this port. End it first, for example a serial monitor.`);
    const connect = () => fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_NONBLOCK | fs.constants.O_NOCTTY);
    let handle;
    try {
      handle = connect();
    } catch (error) {
      throw refuse({ EBUSY: 'Another program uses this port. End it first, for example a serial monitor.', EACCES: 'You may not open this port. On Linux, add yourself to the group that owns it, often dialout.' }[error.code] ?? `The port could not be opened. ${error.message}`);
    }
    const part = Buffer.alloc(65536);
    // Gives the bytes that came, or null if there are none.
    const read = () => {
      try {
        const size = fs.readSync(handle, part);
        if (size === 0) throw new Error('The port has ended.');
        return part.subarray(0, size);
      } catch (error) {
        if (error.code === 'EAGAIN') return null;
        throw error;
      }
    };
    let timer = null;
    let over = false;
    const end = (reason) => {
      if (over) return;
      over = true;
      clearInterval(timer);
      fs.closeSync(handle);
      if (open.get(port) === end) {
        open.delete(port);
        writers.delete(port);
      }
      response.end(reason ? `${JSON.stringify({ end: reason })}\n` : undefined);
    };
    open.set(port, end);
    response.on('close', () => end());
    try {
      await prepare(handle, speed);
      // Node makes the input of a program that it starts wait for bytes, and that holds for this
      // handle too. A read from a silent chip would then stop the whole server. A second handle
      // does not wait, and as the first is still open the control lines do not move.
      if (!over) {
        const waits = handle;
        handle = connect();
        fs.closeSync(waits);
      }
      // What came at the old speed is no text.
      while (!over && read());
    } catch (error) {
      if (over) return;
      over = true;
      open.delete(port);
      fs.closeSync(handle);
      throw error;
    }
    if (over || response.destroyed) return end();
    const decoder = new TextDecoder();
    response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', connection: 'close' });
    response.flushHeaders();
    const write = async (bytes) => {
      for (let sent = 0, tries = 0; sent < bytes.length;) {
        if (over) throw refuse('Nobody listens to this port any more.');
        try {
          sent += fs.writeSync(handle, bytes, sent);
        } catch (error) {
          if (error.code !== 'EAGAIN' || ++tries > 100) throw refuse('The port did not take the line.');
          await new Promise((resolve) => { setTimeout(resolve, every); });
        }
      }
    };
    // A line that has to wait for the port must not be mixed with the next one.
    let turn = Promise.resolve();
    writers.set(port, (bytes) => {
      const result = turn.then(() => write(bytes));
      turn = result.catch(() => {});
      return result;
    });
    timer = setInterval(() => {
      try {
        // A page that does not take the text must not fill the memory of the server.
        for (let bytes; !response.writableNeedDrain && (bytes = read());) response.write(`${JSON.stringify({ t: Date.now(), text: decoder.decode(bytes, { stream: true }) })}\n`);
      } catch {
        end('The port has gone. The board was unplugged, or its USB port restarted.');
      }
    }, every);
  }

  // Sends one line to the app, with the end of line that ESP-IDF reads in every setting.
  async function send({ port, text }) {
    if (typeof text !== 'string' || text.length > 1000 || /[\x00-\x1f\x7f]/.test(text)) throw refuse('Send one line of at most 1000 characters.');
    const write = writers.get(port);
    if (!write) throw refuse('Listen to this port first.');
    await write(Buffer.from(`${text}\n`));
    return {};
  }

  return { ports, listen, send, end: () => {
    closed = true;
    for (const end of open.values()) end();
  } };
}

module.exports = { createUart };
