// The panel under the traffic. The telnet console has what goes over the command port, so every
// command, typed or sent by a button, with its answer. It leads from a command to its transfers.
// The OpenOCD console has what OpenOCD prints in its own terminal, debug lines included.
'use strict';
function EspConsole({ send, open }) {
  const $ = (id) => document.getElementById(id);
  const { escape, paint } = DebugWords;
  const past = []; // The commands that were typed.
  const most = 500;
  let recalled = 0;
  let kept = ''; // What stood in the line before the reader went back in time.
  let lines = []; // Each command with its answer and its recording, or null if that is gone.

  const words = (output) => output.map(({ level, text }) => {
    const mark = { Error: 'Error', Warn: 'Warning' }[level.trim()];
    return `<div class="${mark ? 'wrong' : ''}">${mark ? `<b>${mark}</b> ` : ''}${paint(text)}</div>`;
  }).join('');

  function filter() {
    const wanted = $('search').value.trim().toLowerCase();
    let hits = 0;
    for (const one of $('said').children) {
      one.hidden = !one.textContent.toLowerCase().includes(wanted);
      hits += !one.hidden;
    }
    $('nothing').textContent = lines.length === 0 ? 'Nothing was sent yet.' : 'No command and no answer has this text.';
    $('nothing').hidden = hits > 0 || $('said').hidden;
  }

  function put({ command, at, failed, output, recording }) {
    const line = { command, at, failed, output, recording };
    lines.push(line);
    $('said').insertAdjacentHTML('beforeend', `<div class="call"><button class="sent"${recording ? ' title="Show its traffic"' : ' disabled title="Its traffic is no longer kept"'}>${escape(command)}</button>${failed ? ' <b class="failed">failed</b>' : ''}${words(output)}</div>`);
    line.element = $('said').lastElementChild;
    if (lines.length > most) lines.shift().element.remove();
  }

  // Goes to the end, so that the last answer can be read.
  function settle() {
    filter();
    $('said').scrollTop = $('said').scrollHeight;
  }

  function add(recording) {
    put({ ...recording, recording });
    settle();
  }

  // Something that the page did with the chip and that has no recording.
  function tell(command, text) {
    put({ command, at: Date.now(), failed: false, output: [{ level: 'User', text }], recording: null });
    settle();
  }

  function mark(shown) {
    for (const { recording, element } of lines) element.classList.toggle('shown', recording !== null && recording === shown);
  }

  // A recording that the page has let go keeps its words here.
  function forget(recording) {
    const line = lines.find((one) => one.recording === recording);
    if (!line) return;
    line.recording = null;
    Object.assign(line.element.querySelector('.sent'), { disabled: true, title: 'Its traffic is no longer kept' });
  }

  const tail = 3000; // So many lines of the log are drawn. The file has all of them.
  let printed = [];
  let marked = null;
  let explained = []; // The lines that the explanations point to.
  let unseen = 0; // Errors that came while the reader was not looking at the log.
  const looking = () => !$('log').hidden && !$('console').hasAttribute('data-folded');

  // Errors and warnings stand out among the debug lines.
  const colour = (text) => {
    const kind = { Error: 'error', 'Warn ': 'warning' }[/^(Error|Warn ) *:/.exec(text)?.[1]];
    return kind ? `<span class="${kind}">${escape(text)}</span>` : escape(text);
  };

  function count() {
    if (looking()) unseen = 0;
    $('errors').textContent = unseen || '';
    $('errors').setAttribute('aria-label', unseen ? `${unseen} new ${unseen === 1 ? 'error' : 'errors'}` : '');
  }

  function drawLog() {
    if ($('log').hidden) return;
    const end = $('log').scrollHeight - $('log').scrollTop - $('log').clientHeight < 30;
    const last = printed.slice(-tail);
    const mark = marked === null ? -1 : last.lastIndexOf(marked);
    $('log').innerHTML = printed.length === 0 ? 'OpenOCD has printed nothing yet.'
      : `${printed.length > tail ? `The last ${tail} of ${printed.length} lines. Save log has all of them.\n` : ''}${last.map((one, at) => (at === mark ? `<mark>${colour(one)}</mark>` : colour(one))).join('\n')}`;
    // Whoever reads further up stays there.
    if (end) $('log').scrollTop = $('log').scrollHeight;
  }

  function log(more) {
    if (more.length === 0) return;
    // At level 4 even the looks of OpenOCD at the chip fill it, so it must not grow for ever.
    printed = printed.concat(more).slice(-most * 2000);
    unseen += more.filter((one) => one.startsWith('Error')).length;
    count();
    drawLog();
    if (more.some((one) => /^(Error|Warn |WARNING)/.test(one))) reasons();
  }

  // At level 4 there are far too many debug lines. Only those of the flash helper are needed.
  async function reasons() {
    explained = printed.filter((one) => !one.startsWith('Debug') || one.includes(' esp_algorithm.c:'));
    const found = await ExplainView.fill($('problems'), explained);
    if (found === null) return;
    for (const one of document.querySelectorAll('.problem-count')) {
      one.textContent = found || '';
      one.setAttribute('aria-label', found ? `${found} ${found === 1 ? 'problem' : 'problems'}` : '');
    }
  }

  // Shows the last line with this text in the log, and marks it until the reader looks elsewhere.
  function reveal(text) {
    marked = text;
    view('log');
    $('log').querySelector('mark')?.scrollIntoView({ block: 'center' });
  }

  function view(name) {
    for (const button of document.querySelectorAll('[data-view]')) {
      button.setAttribute('aria-pressed', button.dataset.view === name);
      $(button.dataset.view).hidden = button.dataset.view !== name;
    }
    $('search').hidden = name !== 'said';
    $('save-log').hidden = name !== 'log';
    // The line at the bottom is for OpenOCD.
    $('send').hidden = name === 'uart';
    fold(true);
    filter();
    drawLog();
    if (name === 'said' || name === 'log') $(name).scrollTop = $(name).scrollHeight;
  }

  $('save-log').addEventListener('click', () => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([printed.join('\n'), '\n'], { type: 'text/plain' }));
    link.download = 'openocd.log';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  });
  for (const button of document.querySelectorAll('[data-view]')) button.addEventListener('click', () => {
    marked = null;
    view(button.dataset.view);
  });

  function fold(open) {
    $('console').toggleAttribute('data-folded', !open);
    $('fold').setAttribute('aria-expanded', open);
    if (open) $('said').scrollTop = $('said').scrollHeight;
    count();
  }

  const height = () => Math.max($('said').offsetHeight, $('log').offsetHeight, $('uart').offsetHeight);
  // The upper edge moves with the pointer or with the arrow keys.
  function resize(wanted) {
    const value = Math.round(Math.min(innerHeight * 0.6, Math.max(60, wanted)));
    $('console').style.setProperty('--tall', `${value}px`);
    $('edge').setAttribute('aria-valuenow', value);
  }
  $('edge').addEventListener('pointerdown', (event) => {
    const from = event.clientY + height();
    $('edge').setPointerCapture(event.pointerId);
    $('edge').onpointermove = (move) => resize(from - move.clientY);
    $('edge').onlostpointercapture = () => { $('edge').onpointermove = null; };
  });
  $('edge').addEventListener('keydown', (event) => {
    const step = { ArrowUp: 20, ArrowDown: -20 }[event.key];
    if (!step) return;
    event.preventDefault();
    resize(height() + step);
  });

  $('fold').addEventListener('click', () => fold($('console').hasAttribute('data-folded')));
  $('search').addEventListener('input', filter);
  $('said').addEventListener('click', (event) => {
    const line = event.target.closest('.sent') && lines.find((one) => one.element.contains(event.target));
    if (line?.recording) open(line.recording);
  });

  $('send').addEventListener('submit', async (event) => {
    event.preventDefault();
    const command = $('line').value.trim();
    // The line stays as it is until the command went out, so that it can be corrected or confirmed.
    if (!command || !await send(command)) return;
    if (past.at(-1) !== command) past.push(command);
    recalled = past.length;
    if ($('line').value.trim() === command) $('line').value = '';
    $('hint').textContent = '';
    $('line').focus();
  });
  $('line').addEventListener('keydown', (event) => {
    const step = { ArrowUp: -1, ArrowDown: 1 }[event.key];
    if (!step || past.length === 0) return;
    event.preventDefault();
    if (recalled === past.length) kept = $('line').value;
    recalled = Math.min(past.length, Math.max(0, recalled + step));
    $('line').value = past[recalled] ?? kept;
  });

  $('problems').addEventListener('click', (event) => {
    const at = event.target.closest('[data-reason]')?.dataset.reason;
    if (at !== undefined) reveal(explained[at]);
  });

  resize(Math.max(140, innerHeight * 0.2));
  view('said');
  fold(innerHeight >= 860);
  // Shows other commands and another log in place of these.
  function fill(content) {
    lines = [];
    $('said').innerHTML = '';
    content.lines.forEach(put);
    settle();
    printed = content.log;
    marked = null;
    unseen = 0;
    count();
    drawLog();
    reasons();
  }
  const contents = () => ({ lines, log: printed });

  return { add, tell, mark, forget, log, fill, contents, reasons };
}
