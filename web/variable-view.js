// Variables of the running app over time. The chip gives 32 bits for each, and what they mean is
// chosen by the reader, since the ELF file does not tell the type. The server uses the first part
// too, so that both agree on what can be watched.
'use strict';
const VariableView = {};
{
  const Map = typeof module !== 'undefined' ? require('./esp-map.js') : EspMap;
  // Only the RAM of the ESP32-P4 is behind a cache. OpenOCD asks the cache to write a line back before
  // it reads, with registers that the app uses too. `sync` is where the line and the caches of the
  // last such request stand, so that a read which the app got in the way of can be told.
  const syncs = { esp32p4: { address: 0x3ff1009c, caches: 0x30, line: 64 } };
  // The names of the cores that OpenOCD may have selected, or null for a chip that is not known.
  VariableView.of = (target) => (Map.knows(target) ? { cores: [target, `${target}.hp.cpu0`, `${target}.hp.cpu1`], sync: Object.hasOwn(syncs, target) ? syncs[target] : null } : null);
  VariableView.most = 4;
  VariableView.kept = 3000; // Samples, which are five minutes.
  // Whether a word at this address can be watched.
  VariableView.holds = (target, address) => Number.isInteger(address) && address % 4 === 0 && Map.at(target, address, 4) === 'RAM';

  const live = 30000; // While it runs, the plots show this many milliseconds.
  const kinds = { unsigned: (word) => word, signed: (word) => word | 0 };
  const whole = (value) => value.toLocaleString('en-US').replace('-', '−');
  const bits = (word) => `0x${word.toString(16).padStart(8, '0')}`;
  const seconds = (time) => `${(time / 1000).toFixed(1)} s`;
  const plain = (text) => text.replace(/[&<>"]/g, (one) => `&#${one.charCodeAt(0)};`);

  // The least and the highest value of each variable, read as the reader wants.
  VariableView.range = (samples, index, kind) => samples.reduce(([low, high], { values }) => {
    const value = kinds[kind](values[index]);
    return [Math.min(low, value), Math.max(high, value)];
  }, [Infinity, -Infinity]);

  // A value stays until the next sample shows another one. Over a gap nothing is drawn, since
  // nobody knows what was there.
  VariableView.path = (samples, index, kind, { from, to }, [low, high]) => {
    const x = (at) => (1000 * (at - from) / (to - from || 1)).toFixed(1);
    const y = ({ values }) => (high === low ? 50 : 95 - 90 * (kinds[kind](values[index]) - low) / (high - low)).toFixed(1);
    // A sample between two gaps is a short line, so that it can be seen.
    return samples.map((one, at) => {
      const next = samples[at + 1];
      return `${at === 0 || one.gap ? `M${x(one.at)} ${y(one)}` : ''}${next && !next.gap ? `H${x(next.at)}V${y(next)}` : at === 0 || one.gap ? 'h2' : ''}`;
    }).join('');
  };

  // The last sample that was taken until this time, or null if a gap or nothing is there.
  VariableView.when = (samples, at) => {
    const index = samples.findLastIndex((one) => one.at <= at);
    const next = samples[index + 1];
    return index < 0 || next?.gap ? (samples[index]?.at === at ? samples[index] : null) : samples[index];
  };

  // Draws all variables and says how it stands. `aim` is the place that the reader points at, from
  // 0 to 1. Without it the numbers are those of now, or the last ones if it has ended.
  VariableView.draw = (place, watched, { kind = 'unsigned', aim = null } = {}) => {
    const { symbols, samples, on, paused } = watched;
    const to = samples.at(-1)?.at ?? 0;
    const from = on ? Math.max(samples[0]?.at ?? 0, to - live) : samples[0]?.at ?? 0;
    const inside = samples.filter((one) => one.at >= from);
    const wanted = from + (aim ?? 0) * (to - from);
    const now = aim !== null ? VariableView.when(inside, wanted) : on && paused ? null : samples.at(-1) ?? null;
    place.innerHTML = symbols.map(({ name, address }, index) => {
      const range = VariableView.range(inside, index, kind);
      const word = now?.values[index];
      const words = range.map((value) => (Number.isFinite(value) ? whole(value) : '–'));
      return `<section class="counted watched"><h3>${plain(name)}<small>${bits(address)}</small></h3>
<div class="figure"><b>${word === undefined ? '–' : whole(kinds[kind](word))}</b><span>${word === undefined ? '–' : bits(word)}</span></div><div class="plot" role="img" aria-label="${plain(name)} over time, from ${words[0]} to ${words[1]}"><svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true"><path class="edge" d="${VariableView.path(inside, index, kind, { from, to }, range)}"/></svg><i class="aim"${aim === null ? ' hidden' : ` style="left:${100 * aim}%"`}></i></div><div class="ends"><span title="The highest value that is shown">${words[1]}</span><span title="The least value that is shown">${words[0]}</span></div></section>`;
    }).join('') + `<div class="axis"><span>${on ? `${seconds(to - from)} ago` : '0 s'}</span><span>${on ? 'now' : seconds(to - from)}</span></div>`;
    return {
      time: to - (samples[0]?.at ?? 0), gaps: samples.filter((one, index) => index > 0 && one.gap).length,
      where: aim === null ? null : `${on ? `${seconds(to - wanted)} ago` : `At ${seconds(wanted - from)}`}${now ? '' : ', nothing is known here'}`,
    };
  };

  // Calls back with the place in the plots that the reader points at, or null. With the keyboard
  // the arrows move it and Escape takes it away.
  VariableView.point = (place, tell) => {
    let aim = null;
    const set = (next) => tell(aim = next);
    place.addEventListener('pointermove', ({ clientX }) => {
      const box = place.querySelector('.plot')?.getBoundingClientRect();
      if (!box?.width) return;
      const at = (clientX - box.left) / box.width;
      if (at >= 0 && at <= 1) set(at);
      else if (aim !== null) set(null);
    });
    for (const name of ['pointerleave', 'blur']) place.addEventListener(name, () => { if (aim !== null) set(null); });
    place.addEventListener('keydown', (event) => {
      const by = { ArrowLeft: -0.01, ArrowRight: 0.01 }[event.key];
      if (by) set(Math.min(1, Math.max(0, (aim ?? 1) + by)));
      else if (event.key === 'Escape' && aim !== null) set(null);
      else return;
      event.preventDefault();
    });
  };
}
if (typeof module !== 'undefined') module.exports = VariableView;
