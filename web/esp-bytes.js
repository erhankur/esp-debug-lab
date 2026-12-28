// Says what the bytes of one USB transfer mean to the adapter. Each half of a byte that is
// sent is one command, and each bit of an answer is one look at TDO.
'use strict';
const EspBytes = {};
{
  const clock = (code) => `one clock with TMS ${code >> 1 & 1} and TDI ${code & 1}${code >> 2 ? ', and TDO is captured' : ''}`;

  // A repeat needs the last clock and the number of repeats since, which can lie in the
  // transfer before. So this looks back until it finds a clock.
  function before(entries, index, at) {
    let repeats = 0;
    for (let entry = index, from = at; entry >= 0; --entry, from = Infinity) {
      const one = entries[entry];
      if (one.way === 'break' || one.loses) return null;
      if (one.way !== 'out') continue;
      for (let place = Math.min(from, one.bytes.length) - 1; place >= 0; --place) {
        const code = parseInt(one.bytes[place], 16);
        if (code < 8) return { code, repeats };
        if (code < 12) return null;
        ++repeats;
      }
    }
    return null;
  }

  // The commands in one byte of a transfer to the adapter, the high half first.
  EspBytes.commands = (entries, index, byte) => [0, 1].map((half) => {
    const at = byte * 2 + half;
    const code = parseInt(entries[index].bytes[at], 16);
    if (code < 8) return { code, clocks: 1, text: clock(code) };
    if (code < 10) return { code, clocks: 0, text: `the reset line of the chip goes ${code & 1 ? 'on' : 'off'}` };
    if (code === 10) return { code, clocks: 0, text: 'flush, so the adapter fills the last byte of its answer and offers it' };
    if (code === 11) return { code, clocks: 0, text: 'a reserved command' };
    const last = before(entries, index, at);
    if (!last) return { code, clocks: null, text: 'repeat the last clock, but that clock is not in this recording' };
    const clocks = (code - 12) * 4 ** last.repeats;
    return { code, clocks, text: clocks === 0 ? 'a digit 0 of the number of repeats, so nothing more here' : `${clocks} more of the last clock, which had TMS ${last.code >> 1 & 1} and TDI ${last.code & 1}${last.code >> 2 ? ', with TDO captured' : ''}` };
  });

  // The bits of one byte of an answer, in the order in which they were captured.
  EspBytes.captured = (entry, byte) => Array.from({ length: 8 }, (_, bit) => parseInt(entry.bytes.slice(byte * 2, byte * 2 + 2), 16) >> bit & 1);
}
if (typeof module !== 'undefined') module.exports = EspBytes;
