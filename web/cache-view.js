// Shows what the cache counters said as a table, with one row for each unit.
'use strict';
const CacheView = {};
{
  const whole = (value) => (value === undefined ? '–' : value === null ? 'full' : value.toLocaleString('en'));
  // Such as 32 KB, lines of 32 bytes.
  const about = (found) => (found ? `<small>${found.size < 1024 ? `${found.size} bytes` : `${found.size / 1024} KB`}, lines of ${found.line} bytes</small>` : '');

  function ratio(row, rated) {
    if (row?.accesses === null || row?.fills === null) return 'full';
    const share = row ? CacheCounters.misses(row) : null;
    if (share === null) return '–';
    const dot = rated ? `<i class="${share < 5 ? 'low' : share < 20 ? 'some' : 'high'}"></i>` : '';
    // A few misses are not the same as none.
    return `${dot}${share > 0 && share < 0.01 ? '&lt; 0.01 %' : `${share.toFixed(2)} %`}`;
  }

  // Fills the place and returns how it stands. While it counts the numbers are those of the last
  // second, otherwise of all since Start.
  CacheView.draw = (place, counted) => {
    const { target, caches, units, on, paused } = counted;
    const known = CacheCounters.of(target);
    const { last, all, time, gaps } = CacheCounters.sum(counted);
    const rows = on && !paused ? CacheCounters.recent(counted, 1000)?.rows : all;
    const lines = units.map((unit, index) => {
      const at = known.caches.findIndex((one) => one.units.includes(unit));
      // The L2 counts its accesses in another way, so its share is not compared with that of an L1.
      return `<tr><th scope="row">${known.units[unit].name}${about(caches?.[at])}</th><td>${whole(rows?.[index].accesses)}</td><td>${whole(rows?.[index].fills)}</td><td>${ratio(rows?.[index], known.caches[at].asks === null)}</td></tr>`;
    });
    place.innerHTML = `<table><thead><tr>${['Cache unit', 'Accesses', 'Misses', 'Miss ratio'].map((name) => `<th scope="col">${name}</th>`).join('')}</tr></thead><tbody>${lines.join('')}</tbody></table>`;
    return { time, gaps, full: Boolean(last?.rows.some((row) => Object.values(row).includes(null))), most: units.map((unit) => CacheCounters.most(target, caches, unit)).find((one) => one !== null) ?? null };
  };
}
