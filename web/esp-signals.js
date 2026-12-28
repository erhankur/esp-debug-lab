// Rebuilds the JTAG signals from the bytes that crossed the USB cable. Those give the order
// of the clocks and the levels at each one, but not when a clock ran. TDO is known only where
// OpenOCD asked for it.
'use strict';
const EspSignals = {};
{
  const jtag = typeof Jtag === 'undefined' ? require('./jtag.js') : Jtag;

  // All clocks of one transfer to the adapter that lie between two numbers. The decoder noted
  // where it stood when the transfer began.
  function clocksIn(entries, index, from, to) {
    const { begin, bytes } = entries[index];
    const result = [];
    let { clock, state, last, repeats, ones, asked, due } = begin;
    for (let digit = 0; digit < bytes.length && clock <= to; ++digit) {
      const code = parseInt(bytes[digit], 16);
      let times = 0;
      if (code < 8) [last, repeats, times] = [code, 0, 1];
      else if (code >= 12) {
        // So many repeats make no sense, and the decoder loses its place here too.
        if (repeats === 6) [state, last, ones] = [null, null, 0];
        times = last === null ? 0 : (code - 12) * 4 ** repeats++;
      }
      else {
        repeats = 0;
        // A flush fills the last byte of the answer.
        if (code === 10) for (; due % 8 !== 0; ++due) ++asked;
      }
      for (let time = 0; time < times && clock <= to; ++time, ++clock) {
        const [tdi, tms, capture] = [last & 1, last >> 1 & 1, last >> 2 & 1];
        const known = state !== null;
        ones = tms ? ones + 1 : 0;
        if (clock >= from) result.push({ clock, tms, tdi, tdo: null, state, out: index, digit, asked: capture && known ? asked : null, back: null, bit: null });
        if (capture && known) {
          ++asked;
          ++due;
        }
        // Five clocks with TMS 1 reset every TAP, so from there the state is known again.
        state = known ? jtag.next[state][tms] : ones >= 5 ? 0 : null;
      }
    }
    return result;
  }

  // The clocks between two numbers, with what came back for them. `near` is a transfer in
  // which or after which the first one lies.
  EspSignals.clocks = (entries, near, from, to) => {
    let start = near;
    while (start > 0 && !(entries[start].begin && entries[start].begin.clock <= from)) --start;
    const result = [];
    for (let index = start; index < entries.length; ++index) {
      const { begin } = entries[index];
      if (!begin) continue;
      if (begin.clock > to) break;
      result.push(...clocksIn(entries, index, from, to));
    }
    let at = start;
    for (const one of result) {
      if (one.asked === null) continue;
      at = Math.max(at, one.out + 1);
      for (; at < entries.length; ++at) {
        const { first, bytes, way, loses } = entries[at];
        if (way === 'break' || loses) break;
        if (first === undefined || one.asked >= first + bytes.length * 4) continue;
        if (one.asked >= first) {
          one.back = at;
          one.bit = one.asked - first;
          one.tdo = parseInt(bytes.slice((one.bit >> 3) * 2, (one.bit >> 3) * 2 + 2), 16) >> (one.bit & 7) & 1;
        }
        break;
      }
    }
    return result;
  };

  // One scan with the clocks that lead into it and out of it.
  EspSignals.scan = ({ entries, items }, index) => {
    const item = items[index];
    return EspSignals.clocks(entries, item.from, Math.max(0, item.first - (item.ir ? 4 : 3)), item.last + 2);
  };

  // The number of the first clock behind a byte of a transfer. It is null if there is none.
  EspSignals.clockOf = (entries, index, byte) => {
    const one = entries[index];
    if (one.begin) return clocksIn(entries, index, 0, Infinity).find((each) => each.digit >> 1 >= byte)?.clock ?? null;
    if (one.first === undefined) return null;
    const asked = one.first + byte * 8;
    for (let at = index - 1; at >= 0; --at) {
      if (!entries[at].begin || entries[at].begin.asked > asked) continue;
      return clocksIn(entries, at, 0, Infinity).find((each) => each.asked !== null && each.asked >= asked)?.clock ?? null;
    }
    return null;
  };

  // The scan around a clock, or the nearest one before it.
  EspSignals.scanAt = ({ items }, clock) => {
    let best = items.length ? 0 : -1;
    for (const [index, { first, ir }] of items.entries()) {
      if (first - (ir ? 4 : 3) > clock) break;
      best = index;
    }
    return best;
  };
}
if (typeof module !== 'undefined') module.exports = EspSignals;
