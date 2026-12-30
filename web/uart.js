// The UART console. It shows only what the app prints on a serial port during a session, and
// sends lines to the app.
'use strict';
function UartConsole({ crash }) {
  const $ = (id) => document.getElementById(id);
  const { escape } = DebugWords;
  const most = 100000;
  const longest = 1000; // A longer line goes on in the next one.
  const room = 20e6; // So many characters are kept.
  const tail = 3000; // So many lines are drawn. The file has all of them.
  let lines = []; // Each line with the time its first character came.
  let size = 0; // The characters of all lines.
  let whole = true; // Whether the last line has ended.
  let stop = null; // Ends the listening.
  let drawing = null;

  const clean = (text) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '');
  const clock = (time) => {
    const at = new Date(time);
    return `${at.toTimeString().slice(0, 8)}.${String(at.getMilliseconds()).padStart(3, '0')}`;
  };
  const kind = (text) => (/^(E \(|Guru Meditation|abort\(\)|assert failed|\*\*\*ERROR)/.test(text) ? 'error' : /^W \(/.test(text) ? 'warning' : '');

  function draw() {
    drawing = null;
    const pane = $('uart-lines');
    const end = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 30;
    pane.innerHTML = lines.length === 0 ? `<span class="hint">${document.body.dataset.file ? 'Nothing from a serial port is in this file.' : stop ? 'Nothing came yet. A reset shows whether the port and the speed are right, since the chip then prints how it starts.' : 'Choose a port and press Open port.'}</span>`
      : `${lines.length > tail ? `The last ${tail} of ${lines.length} lines. Save has all of them.\n` : ''}${lines.slice(-tail).map(({ t, text }) => {
        const plain = clean(text);
        return `<time>${clock(t)}</time> <span class="${kind(plain)}">${escape(plain)}</span>`;
      }).join('\n')}`;
    $('uart-crash').hidden = Boolean(document.body.dataset.file) || !Crash.find(lines);
    if (end) pane.scrollTop = pane.scrollHeight;
  }
  // A fast app prints far more often than anybody can read.
  const redraw = () => { drawing ??= setTimeout(draw, 80); };

  function add(t, text) {
    const parts = text.split('\n');
    parts.forEach((part, index) => {
      const ends = index < parts.length - 1;
      for (let at = 0; at < part.length || (whole && ends && at === 0);) {
        if (whole || lines.at(-1).text.length >= longest) lines.push({ t, text: '' });
        whole = false;
        const line = lines.at(-1);
        const piece = part.slice(at, at + longest - line.text.length);
        line.text += piece;
        at += piece.length || 1;
      }
      if (ends) whole = true;
    });
    size += text.length;
    if (lines.length > most || size > room) {
      lines = lines.slice(lines.length >> 2);
      size = lines.reduce((sum, one) => sum + one.text.length, 0);
    }
    redraw();
  }

  const source = () => `${$('uart-port').value.replace(/^cu\./, '')}, ${$('uart-speed').value}`;
  function say(text, bad = false) {
    $('uart-state').textContent = text;
    $('uart-state').classList.toggle('bad', bad);
  }

  function show() {
    $('uart-listen').textContent = stop ? 'Close port' : 'Open port';
    $('uart-port').hidden = $('uart-speed').hidden = Boolean(stop);
    $('say').hidden = !stop;
    redraw();
  }

  const ask = async (name, value, signal) => {
    const response = await LabKey.post(`/api/uart/${name}`, JSON.stringify(value), { signal });
    if (!response.ok) throw new Error((await response.json()).error);
    return response;
  };

  // The ports that are there now. A chosen one stays chosen.
  async function find() {
    if (stop) return;
    try {
      const { ports } = await (await ask('ports', {})).json();
      if (stop) return; // Somebody listens since the question was sent.
      const old = $('uart-port').value;
      if (ports.join() === [...$('uart-port').options].map((one) => one.value).join() && ports.length) return;
      $('uart-port').innerHTML = ports.map((one) => `<option value="${escape(one)}">${escape(one.replace(/^cu\./, ''))}</option>`).join('') || '<option value="">No port found</option>';
      if (ports.includes(old)) $('uart-port').value = old;
      $('uart-listen').disabled = ports.length === 0;
    } catch (error) {
      say(error.message, true);
    }
  }

  async function listen() {
    const port = $('uart-port').value;
    const mine = new AbortController();
    stop = () => mine.abort();
    say('');
    show();
    let reason = '';
    try {
      const response = await ask('listen', { port, speed: Number($('uart-speed').value) }, mine.signal);
      say(source());
      let rest = '';
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      for (let { done, value } = await reader.read(); !done; { done, value } = await reader.read()) {
        const all = (rest + value).split('\n');
        rest = all.pop();
        for (const one of all.map((line) => JSON.parse(line))) {
          if (one.end) reason = one.end;
          else add(one.t, one.text);
        }
      }
      reason ||= 'ESP Debug Lab has ended the connection.';
    } catch (error) {
      if (!mine.signal.aborted) reason = error.message === 'network error' ? 'ESP Debug Lab does not answer any more.' : error.message;
    }
    stop = null;
    say(reason, Boolean(reason));
    whole = true;
    show();
    find();
  }

  $('uart-listen').addEventListener('click', () => (stop ? stop() : listen()));
  $('uart-port').addEventListener('pointerdown', find);
  $('uart-port').addEventListener('focus', find);
  $('uart-crash').addEventListener('click', crash);
  // The line stays until it was sent.
  $('say').addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = $('say-line').value;
    try {
      await ask('send', { port: $('uart-port').value, text });
      if ($('say-line').value === text) $('say-line').value = '';
      if (stop) say(source());
    } catch (error) {
      say(error.message, true);
    }
  });
  $('uart-clear').addEventListener('click', () => {
    lines = [];
    size = 0;
    whole = true;
    redraw();
  });
  $('uart-save').addEventListener('click', () => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([lines.map(({ t, text }) => `${clock(t)} ${clean(text)}\n`).join('')], { type: 'text/plain' }));
    link.download = 'uart.log';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  });
  draw();

  // Where nobody sees the console, the port is free for other programs.
  return {
    find,
    redraw,
    stop: () => stop?.(),
    listening: () => Boolean(stop),
    contents: () => lines,
    fill(list) {
      lines = list;
      size = lines.reduce((sum, one) => sum + one.text.length, 0);
      whole = true;
      redraw();
    },
  };
}
