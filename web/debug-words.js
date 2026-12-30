// Draws values and debug registers. A register becomes its 32 bits,
// and a colour leads from each field to its meaning.
'use strict';
const DebugWords = {};
{
  const escape = (text) => String(text).replace(/[&<>"']/g, (one) => `&#${one.charCodeAt(0)};`);
  const hex = (value) => `0x${value.toString(16).padStart(8, '0')}`;
  // A number in hex is a value and gets its colour.
  const paint = (text) => text.split(/(\b0x[0-9a-f]+\b)/).map((part, at) => (at % 2 ? `<b class="value">${part}</b>` : escape(part))).join('');
  // The bits of a number, the highest one first.
  function bits(value, width) {
    let text = '';
    for (let bit = width - 1; bit >= 0; --bit) {
      text += value >>> bit & 1;
      if (bit % 4 === 0 && bit > 0) text += ' ';
    }
    return text;
  }

  // A register as its 32 bits, 31 to 16 above 15 to 0. Each field that is not 0 has a colour,
  // and the same colour marks its meaning below.
  function fields(register, value) {
    const all = (register?.fields ?? []).map(([name, high, low, about]) => ({ name, high, low, about, value: (value >>> low) % 2 ** (high - low + 1) }));
    const set = all.filter((one) => one.value !== 0).map((one, at) => ({ ...one, colour: `f${at % 5}` }));
    const zero = all.filter((one) => one.value === 0);
    let cells = '';
    let plain = false; // Whether a bit is 1 that no field covers.
    for (let row = 31; row > 0; row -= 16) {
      for (let bit = row; bit > row - 16; --bit) cells += `<small>${bit}</small>`;
      for (let bit = row; bit > row - 16; --bit) {
        const field = set.find((one) => one.high >= bit && one.low <= bit);
        const other = field ?? all.find((one) => one.high >= bit && one.low <= bit);
        const kind = field ? `${field.colour}${bit === field.high ? ' first' : ''}${bit === field.low ? ' last' : ''}` : value >>> bit & 1 ? 'one' : '';
        const text = value >>> bit & 1;
        plain ||= text === 1 && !other;
        cells += `<span class="${kind}" title="bit ${bit}${other ? `, ${other.name}` : ''}">${text}</span>`;
      }
    }
    const number = (one) => (one.value > 9 ? `0x${one.value.toString(16)}` : one.value);
    const list = set.map((one) => `<dt><code class="${one.colour}">${one.name}${one.high === one.low ? '' : ` = ${number(one)}`}</code> <small>${one.high === one.low ? `bit ${one.high}` : `bits ${one.high} to ${one.low}`}</small></dt><dd>${escape(one.about)}</dd>`).join('');
    return `<div class="map" role="img" aria-label="The 32 bits, the highest first, ${bits(value, 32)}">${cells}</div>${list ? `<dl class="meaning">${list}</dl>` : ''}${zero.length ? `<p class="zeros">These are 0. ${zero.map((one) => `<code>${one.name}</code>`).join(', ')}</p>` : ''}${list && plain ? `<p class="zeros">${escape(register.rest ?? 'A 1 without a colour belongs to a field that is not explained here.')}</p>` : ''}`;
  }

  // How well a finding is known. The Help menu explains the three words.
  const sure = (level) => `<span class="sure ${level}">${level[0].toUpperCase()}${level.slice(1)}</span> `;

  Object.assign(DebugWords, { escape, hex, paint, bits, fields, sure });
}
if (typeof module !== 'undefined') module.exports = DebugWords;
