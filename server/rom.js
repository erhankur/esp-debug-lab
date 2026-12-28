// The functions in the ROM of a chip. ESP-IDF has a file with their names for each revision that it
// knows, but a newer chip can have them at other places. The ROM begins with a table of jumps to them,
// and the ELF file of an app names the places in this table, so the chip itself says what fits.
'use strict';
const EspMap = require('../web/esp-map.js');
const { romsOf } = require('./crash.js');
const { readSymbols } = require('./program.js');

const longest = 0x2000; // The table of no chip has more bytes.

// Where a jump leads, or null for another word.
function jump(word, at) {
  if ((word & 0xfff) !== 0x06f) return null;
  return at + ((word >> 31 << 20) | (word & 0xff000) | (word >>> 20 & 1) << 11 | (word >>> 21 & 0x3ff) << 1);
}

// The functions by their address, and whether they are `exact`, which is so with a file that fits to
// the chip. Else only the start of each function in the table is known, and what follows it counts as
// a part of it. `read` gives so many words of the chip from an address.
async function readRom({ elf, target }, read) {
  const starts = new Map();
  const tables = Map.groupBy((await readSymbols(elf, true)).filter(({ address }) => address % 4 === 0 && EspMap.at(target, address) === 'ROM'), ({ address }) => EspMap.range(target, address)[0]);
  for (const [low, all] of tables) {
    const entries = all.filter(({ address }) => address < low + longest);
    if (entries.length === 0) continue;
    const words = await read(low, Math.max(...entries.map(({ address }) => address - low)) / 4 + 1);
    for (const { name, address } of entries) {
      const to = jump(words[(address - low) / 4], address);
      if (to !== null && EspMap.at(target, to) === 'ROM') starts.set(name, to);
    }
  }
  for (const file of romsOf(target)) {
    const list = await readSymbols(file).catch(() => []);
    const known = list.filter(({ name }) => starts.has(name));
    if (known.length > 0 && known.filter(({ name, address }) => starts.get(name) === address).length > 0.9 * known.length) return { list, exact: true };
  }
  const list = [...starts].map(([name, address]) => ({ name, address })).sort((one, other) => one.address - other.address);
  return { list: list.map((one) => ({ ...one, size: (list.find(({ address }) => address > one.address)?.address ?? one.address + 256) - one.address })), exact: false };
}

module.exports = { jump, readRom };
