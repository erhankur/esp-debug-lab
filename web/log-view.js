// Shows a log of OpenOCD from a file, with its commands on the left and its lines on the right.
'use strict';
function LogView() {
  const $ = (id) => document.getElementById(id);
  const { escape } = DebugWords;
  const row = 20; // The height of a line, as in the style sheet.
  let log = null;
  let shown = null; // The places of the lines that are listed, or null for all.
  let chosen = -1;

  const clock = (time) => (time < 0 ? '' : `${(time / 1000).toFixed(3)} s`);
  const many = (count, one) => `${count.toLocaleString('en-US')} ${one}${count === 1 ? '' : 's'}`;

  // A list that draws only the rows in sight, since a log can have a million.
  function list(pane, draw) {
    const inner = pane.firstElementChild;
    let count = 0;
    const paint = () => {
      const from = Math.max(0, Math.floor(pane.scrollTop / row) - 10);
      const to = Math.min(count, from + Math.ceil(pane.clientHeight / row) + 20);
      let text = '';
      for (let at = from; at < to; ++at) text += draw(at);
      inner.style.paddingTop = `${from * row}px`;
      inner.style.height = `${count * row}px`;
      inner.innerHTML = text;
    };
    pane.addEventListener('scroll', paint);
    new ResizeObserver(paint).observe(pane);
    return {
      paint,
      fill(size) {
        count = size;
        pane.scrollTop = 0;
        paint();
      },
      go(at) {
        pane.scrollTop = Math.max(0, at * row - pane.clientHeight / 3);
        paint();
      },
    };
  }

  const commands = list($('log-commands'), (index) => {
    const { time, text, took, failed, at } = log.commands[index];
    const next = log.commands[index + 1]?.at ?? log.lines.length;
    return `<button data-command="${index}" aria-pressed="${chosen >= at && chosen < next}" title="${escape(text)}"><small>${clock(time)}</small><span>${escape(text)}</span>${failed ? '<b class="error">error</b>' : ''}<small>${took === null ? '' : `${took} ms`}</small></button>`;
  });
  const lines = list($('log-lines'), (index) => {
    const at = shown ? shown[index] : index;
    const kind = { [OpenOcdLog.warning]: 'warning', [OpenOcdLog.error]: 'error' }[log.level[at]] ?? '';
    return `<div class="line ${kind}${at === chosen ? ' chosen' : ''}" data-line="${at}"${shown ? ' role="button" tabindex="0"' : ''}><small>${at + 1}</small>${escape(log.lines[at])}</div>`;
  });

  function filter() {
    if (!log) return;
    const text = $('log-search').value;
    const level = Number($('log-level').value);
    shown = text || level ? OpenOcdLog.find(log, text, level) : null;
    $('log-found').textContent = shown ? `${many(shown.length, 'line')}. Click one to see it among all others.` : '';
    lines.fill(shown ? shown.length : log.lines.length);
  }

  // Shows one line among all others, so what was searched for is taken back.
  function reveal(at) {
    chosen = at;
    if (shown) {
      $('log-search').value = '';
      $('log-level').value = '0';
      filter();
    }
    lines.go(at);
    commands.paint();
  }

  $('log-reasons').addEventListener('click', (event) => {
    const at = event.target.closest('[data-reason]')?.dataset.reason;
    if (at !== undefined) reveal(Number(at));
  });

  let waiting = null;
  $('log-search').addEventListener('input', () => {
    clearTimeout(waiting);
    waiting = setTimeout(filter, 150);
  });
  $('log-level').addEventListener('change', filter);
  $('log-commands').addEventListener('click', (event) => {
    const index = event.target.closest('[data-command]')?.dataset.command;
    if (index === undefined) return;
    reveal(log.commands[index].at);
    $('log-commands').querySelector(`[data-command="${index}"]`)?.focus({ preventScroll: true });
  });
  const pick = (event) => {
    const line = event.target.closest('[data-line]');
    // Whoever marks text to copy it wants to stay here.
    if (!line || !shown || String(getSelection())) return;
    reveal(Number(line.dataset.line));
    let index = log.commands.length - 1;
    while (index > 0 && log.commands[index].at > chosen) --index;
    commands.go(index);
  };
  $('log-lines').addEventListener('click', pick);
  $('log-lines').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') pick(event);
  });

  return (text) => {
    // A file that is no log leaves the one before on the page.
    log = OpenOcdLog.read(text);
    chosen = -1;
    const last = log.time.at(-1) ?? -1;
    $('log-about').textContent = [log.version ? `OpenOCD ${log.version}` : 'OpenOCD of an unknown version', many(log.lines.length, 'line'), many(log.errors, 'error'), many(log.warnings, 'warning'), ...(last >= 0 ? [clock(last)] : [])].join(', ');
    $('log-note').textContent = !log.timed ? 'This log has no times and names no commands. OpenOCD writes both from debug level 3 on.'
      : log.polled ? 'At debug level 4 the log does not show when a command ended, so there is no duration.'
        : 'The duration runs to the last line before the next command. An error in between is marked, also if something else caused it, such as GDB.';
    $('log-commands').hidden = log.commands.length === 0;
    $('log-search').value = '';
    $('log-level').value = '0';
    commands.fill(log.commands.length);
    filter();
    ExplainView.forget();
    return ExplainView.fill($('log-reasons'), log.lines);
  };
}
