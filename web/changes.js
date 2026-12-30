// The code that writes to a variable, as the hardware watchpoint saw it.
'use strict';
const Changes = {};
{
  const Words = typeof module !== 'undefined' ? require('./debug-words.js') : DebugWords;
  const whole = (value) => value.toLocaleString('en-US');
  const bits = (value, size) => `0x${value.toString(16).padStart(2 * size, '0')}`;
  // Large values are mostly addresses or flags.
  const say = (value, size) => (value < 65536 ? whole(value) : bits(value, size));
  const place = ({ name, rom, file, line }) => `${name ? `${name}()` : rom ? 'Code' : 'Code without a name'}${file ? ` at ${file}:${line}` : rom ? ' in the ROM' : ''}`;

  // One line of code can have several instructions that write, so they are added up. Among lines with
  // as many writes the last one comes first, since it can be the one that did the damage.
  Changes.lines = (rows) => {
    const lines = new Map();
    for (const { pc, writes, was, now, at, by } of rows) {
      const key = [by.start ?? by.name ?? pc, by.line, by.caller?.start, by.caller?.line].join(' ');
      const line = lines.get(key) ?? { by, writes: 0, at: -1 };
      lines.set(key, { ...line, writes: line.writes + writes, ...(at > line.at && { pc, was, now, at }) });
    }
    return [...lines.values()].sort((one, other) => other.writes - one.writes || other.at - one.at);
  };

  // `name` is the variable, and `by` the write that the search was told to stop at.
  Changes.draw = ({ name, size, rows, by }) => {
    const { escape } = Words;
    const said = ({ text }) => (text ? `<code>${escape(text)}</code>` : '');
    const lines = Changes.lines(rows);
    const most = lines[0]?.writes ?? 1;
    const calls = by?.calls.map(escape).join('\n');
    return (by ? `<section class="reason"><h4>${Words.sure('confirmed')}Write to ${escape(name)} by ${Crash.ownCall(by.calls)}</h4><p>The value changed from ${say(by.was, size)} to ${say(by.now, size)}. Target halted immediately after the write, ${Crash.where(by)}.</p>${Crash.source(by.source)}<p>Call stack</p><pre>${calls}</pre></section>` : '')
      + lines.map(({ by: code, pc, writes, was, now }) => `<section class="writer"><h3>${escape(place(code))}<small>${bits(pc, 4)}</small></h3>${said(code)}${code.caller ? `<p>Called by ${escape(place(code.caller))}</p>${said(code.caller)}` : ''}
<div><span class="track"><span class="bar-of" style="width:${100 * writes / most}%"></span></span><b>${whole(writes)} ${writes === 1 ? 'write' : 'writes'}</b><span>last ${say(was, size)} → ${say(now, size)}</span></div></section>`).join('');
  };
}
if (typeof module !== 'undefined') module.exports = Changes;
