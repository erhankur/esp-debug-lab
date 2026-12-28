// The memory that the reader asked for, as a table. A click on a value changes it. Nothing is
// read again without being asked, since reading a peripheral can change its state.
'use strict';
const EspMemory = {};
{
  const { escape } = DebugWords;
  const digits = (value, size) => value.toString(16).padStart(size * 2, '0');

  // A number as people type it, or an error if it does not fit into so many bytes.
  EspMemory.number = (text, size) => {
    const value = /^(0x[0-9a-f]+|\d+)$/i.test(text.trim()) ? Number(text) : NaN;
    if (!(value < 2 ** (size * 8))) throw new Error(`Type a number that fits into ${size * 8} bits, such as 0x10 or 16.`);
    return value;
  };

  // The values in what mdw, mdh and mdb answer.
  EspMemory.parse = (output) => output.flatMap(({ text }) => /^0x[0-9a-f]+: ((?:[0-9a-f]+ ?)+)$/i.exec(text)?.[1].trim().split(' ') ?? []).map((one) => parseInt(one, 16));

  // `old` holds the values of the read before by their address, and `written` the addresses
  // that were written since, whose values nobody has read back.
  EspMemory.table = ({ address, size, values, old, written }) => {
    const across = 16 / size;
    let rows = '';
    for (let first = 0; first < values.length; first += across) {
      const line = values.slice(first, first + across);
      const cells = line.map((value, index) => {
        const at = address + (first + index) * size;
        const kind = written.has(at) ? 'written' : old.has(at) && old.get(at) !== value ? 'changed' : value === 0 ? 'zero' : '';
        return `<button class="value ${kind}" data-cell="${at}" aria-label="0x${digits(at, 4)} holds 0x${digits(value, size)}" title="${written.has(at) ? 'Written, not read back' : 'Change this value'}">${digits(value, size)}</button>`;
      }).join('');
      const text = line.flatMap((value) => Array.from({ length: size }, (_, byte) => Math.floor(value / 256 ** byte) % 256)).map((byte) => (byte > 31 && byte < 127 ? String.fromCharCode(byte) : '.')).join('');
      rows += `<div class="cell-row"><span class="number">${digits(address + first * size, 4)}</span><span class="across">${cells}</span><span class="ascii">${escape(text)}</span></div>`;
    }
    return rows;
  };

  // Puts an input in the place of a value. Enter hands the new text on, and leaving gives up.
  EspMemory.edit = (button, commit) => {
    const input = document.createElement('input');
    input.className = 'editing';
    input.value = button.textContent.startsWith('0x') ? button.textContent : `0x${button.textContent}`;
    input.setAttribute('aria-label', 'New value');
    input.spellcheck = false;
    let over = false;
    const leave = () => {
      if (over) return;
      over = true;
      if (input.isConnected) input.replaceWith(button);
    };
    input.addEventListener('blur', leave);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        const { value } = input;
        leave();
        commit(value);
      } else if (event.key === 'Escape') {
        leave();
        button.focus();
      }
    });
    button.replaceWith(input);
    input.select();
  };
}
