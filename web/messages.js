// Finds in OpenOCD's source what stands behind a line of its log. The data is messages.json,
// which tools/openocd-messages.js makes from the source of each release.
'use strict';
function Messages({ source, releases, codes, messages }) {
  const number = '(-?(?:0[xX])?[0-9a-fA-F]+)';
  // The printed text as a pattern. Its numbers are kept, since one can be a code.
  const pattern = (text) => new RegExp(`^${text.split(/(%(?:[-+ #0-9.*]*)(?:hh|h|ll|l|z)?[a-zA-Z%])/).map((part, at) => {
    if (at % 2 === 0) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    if (part === '%%') return '%';
    return /[diuxX]$/.test(part) ? number : '.*?';
  }).join('')}\\s*$`);
  const all = messages.map((one) => ({ ...one, weight: one.text.replace(/%\S*?[a-zA-Z]/g, '').length }));

  function code(table, values) {
    for (const text of values) {
      // Old releases print a negative code as a large number.
      const value = Number(text) > 0x7fffffff ? Number(text) - 0x100000000 : Number(text);
      const name = codes[table]?.[value];
      if (name && value !== 0) return { value: /x/i.test(text) ? text : String(value), name, stub: table !== 'openocd' };
    }
    return null;
  }

  // Gives the function, the condition and the code, or null if the source has no such text.
  // A text that several functions print is told apart only by a log of level 3.
  const known = new Map(); // A live log repeats its errors.
  return function find(line, release, exact) {
    const key = `${release} ${exact} ${line.replace(/: \d+ \d+ (?=\S+\.c:)/, ': 0 0 ')}`;
    if (!known.has(key)) known.set(key, look(line, release, exact));
    return known.get(key);
  };

  function look(line, release, exact) {
    const [, said] = /^\W*(?:Error|Warn) *: ?(.*)$/.exec(line) ?? [];
    if (said === undefined) return null;
    const [, file, at, name, rest] = /^\d+ \d+ (\S+\.c):(\d+) (\w+)\(\): (.*)$/.exec(said) ?? [];
    const text = (rest ?? said).replace(/^\[[\w.]+\] /, '').trim();
    const index = releases.indexOf(release);
    let fits = all.filter((one) => {
      if (file && (one.name !== name || !one.file.endsWith(`/${file}`))) return false;
      if (index >= 0 && !one.lines[index]) return false;
      one.pattern ??= pattern(one.text);
      return one.pattern.test(text);
    });
    const best = Math.max(...fits.map((one) => one.weight));
    fits = fits.filter((one) => one.weight === best);
    if (fits.length === 0) return null;
    const tables = new Set(fits.map((one) => one.table));
    const found = { code: tables.size === 1 && fits[0].table ? code(fits[0].table, fits[0].pattern.exec(text).slice(1)) : null, places: new Set(fits.map((one) => one.file + one.name)).size };
    if (found.places > 1) return found;
    const [one] = fits;
    const row = Number(at) || one.lines[index];
    const same = fits.length === 1;
    return { ...found, file: one.file, name: one.name, when: same ? one.when : undefined, after: same ? one.after : undefined,
      link: exact && index >= 0 && row ? `${source}v0.12.0-esp32-${release}/${one.file}#L${row}` : null };
  }
}
if (typeof module !== 'undefined') module.exports = Messages;
