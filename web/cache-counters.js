// The cache counters of the chips that ESP Debug Lab can monitor, and what two samples of them say.
// The addresses and masks come from cache_ll.h, cache_periph.c and cache_reg.h of ESP-IDF. The
// server takes them only from here and never from the page.
'use strict';
const CacheCounters = {};
{
  // The registers of one stream of requests stand one after the other in this order. What follows
  // the hits is named as in esp_cache_cnt.h, since the hardware's MISS counts stalls and not misses.
  const kinds = ['accesses', 'stalls', 'conflicts', 'fills', 'writebacks'];
  const unit = (name, control, mask, first, count) => ({ name, control, mask, first, count });

  // The size and the line of a cache stand in two registers, one after the other, with one bit set
  // in each. `shared` says who else uses it. No register tells the number of ways.
  // `asks` is the unit that counts two accesses for each line that the cache before it asks for.
  const cache = (address, units, shared, asks = null) => ({ address, units, shared, asks });

  // `cores` are the names that OpenOCD gives the high power cores. A write of a bit in `clear`
  // clears a counter, and it stands 16 bits above the one that switches it on. `reads` are runs of counters, which all can be read while they count. `first` is
  // the place of a unit's first counter in what these runs give. Functions are only `searched` on a
  // chip with one core and with one unit for instructions and then one for data.
  const targets = {
    esp32c5: {
      searched: true,
      cores: ['esp32c5', 'esp32c5.hp.cpu0'],
      controls: [{ address: 0x600c8178, clear: 0x003c0000 }],
      reads: [[0x600c81bc, 10]],
      units: [unit('L1 instructions', 0, 0x10, 0, 4), unit('L1 data', 0, 0x20, 5, 5)],
      caches: [cache(0x600c8018, [0, 1], 'for instructions and data')],
    },
    // Both hardware versions of the P4 have the same addresses. The first was tried on a chip v1.0.
    esp32p4: {
      cores: ['esp32p4', 'esp32p4.hp.cpu0', 'esp32p4.hp.cpu1'],
      controls: [{ address: 0x3ff1017c, clear: 0x00ff0000 }, { address: 0x3ff102fc, clear: 0xff000000 }],
      reads: [[0x3ff10180, 8], [0x3ff101c0, 10], [0x3ff10300, 8], [0x3ff10340, 10]],
      units: [unit('L1 instructions, core 0', 0, 0x01, 0, 4), unit('L1 instructions, core 1', 0, 0x02, 4, 4), unit('L1 data, core 0', 0, 0x10, 8, 5), unit('L1 data, core 1', 0, 0x20, 13, 5),
        unit('L2 instructions, core 0', 1, 0x0100, 18, 4), unit('L2 instructions, core 1', 1, 0x0200, 22, 4),
        unit('L2 data, core 0', 1, 0x1000, 26, 5), unit('L2 data, core 1', 1, 0x2000, 31, 5)],
      caches: [cache(0x3ff10010, [0, 1], 'for each core'), cache(0x3ff10018, [2, 3], 'for both cores'), cache(0x3ff10278, [4, 5, 6, 7], 'for instructions and data of both cores', 6)],
    },
  };
  CacheCounters.of = (target) => (Object.hasOwn(targets, target) ? targets[target] : null);
  CacheCounters.size = ({ reads }) => reads.reduce((sum, [, count]) => sum + count, 0);

  // The bytes of a cache and of its line, from the values of the two registers. The lowest bit is
  // 256 bytes for the size and 8 bytes for the line. Null if not exactly one known bit is set.
  CacheCounters.geometry = (size, line) => {
    const place = (value, last) => (value > 0 && Number.isInteger(Math.log2(value)) && Math.log2(value) <= last ? Math.log2(value) : null);
    const [large, small] = [place(size, 12), place(line, 5)];
    return large === null || small === null || 256 << large < 8 << small ? null : { size: 256 << large, line: 8 << small };
  };

  // The most percent that a unit can show for memory read in order, or null if that is no question.
  // An ESP32-P4 that found nothing in L2 showed 25 % with lines of 128 bytes and 50 % with 64.
  CacheCounters.most = (target, caches, unit) => {
    const index = targets[target].caches.findIndex(({ asks }) => asks === unit);
    const [before, own] = [caches?.[index - 1], caches?.[index]];
    return before && own ? 50 * before.line / own.line : null;
  };

  // A counter stops at this value and does not begin again at 0, as tests on an ESP32-C5 and an
  // ESP32-P4 showed. It counts again only after it was cleared, which a reset of the chip does.
  const full = 2 ** 32 - 1;

  // What was counted between two samples, or null if nobody can say. A sample with a `gap` does not
  // go on from the one before it. No counter ever goes back, so one that did was cleared. A counter
  // that is full has no value here.
  CacheCounters.between = (target, units, one, next) => {
    const time = next.at - one.at;
    if (next.gap || !(time > 0)) return null;
    const { units: known } = targets[target];
    const places = units.flatMap((index) => Array.from({ length: known[index].count }, (_, place) => known[index].first + place));
    if (places.some((place) => next.values[place] < one.values[place])) return null;
    const rows = units.map((index) => {
      const { first, count } = known[index];
      return Object.fromEntries(kinds.slice(0, count).map((kind, place) => [kind, next.values[first + place] === full ? null : next.values[first + place] - one.values[first + place]]));
    });
    return { time, rows };
  };

  // Percent of the accesses for which a line had to come from the next level.
  CacheCounters.misses = ({ accesses, fills }) => (accesses > 0 && fills !== null ? 100 * fills / accesses : null);

  // The last interval, and for each unit the sum of all in which both of its counters are known.
  CacheCounters.sum = ({ target, units, samples }) => {
    const all = units.map(() => ({ accesses: 0, fills: 0 }));
    let last = null;
    let time = 0;
    let gaps = 0;
    for (let index = 1; index < samples.length; ++index) {
      const one = CacheCounters.between(target, units, samples[index - 1], samples[index]);
      last = one;
      if (!one) {
        gaps++;
        continue;
      }
      time += one.time;
      for (const [place, { accesses, fills }] of one.rows.entries()) {
        if (accesses === null || fills === null) continue;
        all[place].accesses += accesses;
        all[place].fills += fills;
      }
    }
    return { last, all, time, gaps };
  };

  // Leaves out every other one of the older samples. The counters go on over what is left out, so the
  // sums stay the same and only the intervals get longer. What stands at a gap stays, and so does the
  // last sample before a counter is full, since nothing can be said about the time after it.
  CacheCounters.thin = (samples) => samples.filter((one, index) => index % 2 === 0 || index >= samples.length - 10 || one.gap || samples[index + 1].gap
    || samples[index + 1].values.some((value, place) => value === full && one.values[place] !== full));

  // What was counted in the last so many milliseconds, or since the last gap if that was later.
  CacheCounters.recent = ({ target, units, samples }, time) => {
    let begin = samples.length - 1;
    while (begin > 0 && !samples[begin].gap && samples.at(-1).at - samples[begin].at < time) begin--;
    return begin < samples.length - 1 ? CacheCounters.between(target, units, samples[begin], samples.at(-1)) : null;
  };
}
if (typeof module !== 'undefined') module.exports = CacheCounters;
