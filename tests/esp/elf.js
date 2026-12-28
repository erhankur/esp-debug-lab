// Makes a small RISC-V ELF file with one function, so that no compiler and no program of
// another project is needed. The function holds the instructions that the caller gives. `hashAt` is
// where the app would keep the hash of this file, as ESP-IDF does, and `more` has the addresses of
// other variables by name, each of 4 bytes. `data` has symbols of the section .dram0.bss, as lists
// of a name, an address, a size and whether it is a function. A name can come twice.
'use strict';
module.exports = (name, address, code, hashAt = null, more = {}, data = []) => {
  const objects = [...(hashAt === null ? [] : [['app_elf_sha256_str', hashAt, 10]]), ...Object.entries(more).map(([one, place]) => [one, place, 4])]
    .map((one) => ({ one, kind: 0x11, section: 1 }))
    .concat(data.map(([title, place, size = 4, code = false]) => ({ one: [title, place, size], kind: code ? 0x12 : 0x11, section: 5 })));
  const text = Buffer.from(code);
  const symbols = Buffer.alloc(32 + objects.length * 16);
  symbols.writeUInt32LE(1, 16); // The name, right after the empty one.
  symbols.writeUInt32LE(address, 20);
  symbols.writeUInt32LE(text.length, 24);
  symbols[28] = 0x12; // A global function.
  symbols.writeUInt16LE(1, 30); // It stands in section 1.
  let strings = Buffer.from(`\0${name}\0`);
  objects.forEach(({ one: [title, place, size], kind, section }, index) => {
    const row = 32 + index * 16;
    symbols.writeUInt32LE(strings.length, row);
    symbols.writeUInt32LE(place, row + 4);
    symbols.writeUInt32LE(size, row + 8);
    symbols[row + 12] = kind; // A global object or function.
    symbols.writeUInt16LE(section, row + 14);
    strings = Buffer.concat([strings, Buffer.from(`${title}\0`)]);
  });
  const names = Buffer.from('\0.text\0.symtab\0.strtab\0.shstrtab\0.dram0.bss\0');
  const parts = [text, symbols, strings, names];
  const places = [];
  let at = 52;
  for (const one of parts) {
    at = Math.ceil(at / 4) * 4;
    places.push(at);
    at += one.length;
  }
  const table = Math.ceil(at / 4) * 4;
  const file = Buffer.alloc(table + 6 * 40);
  parts.forEach((one, index) => one.copy(file, places[index]));
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]).copy(file);
  // An executable for RISC-V with compressed instructions.
  file.writeUInt16LE(2, 16);
  file.writeUInt16LE(243, 18);
  file.writeUInt32LE(1, 20);
  file.writeUInt32LE(address, 24);
  file.writeUInt32LE(table, 32);
  file.writeUInt32LE(1, 36);
  [52, 0, 0, 40, 6, 4].forEach((one, index) => file.writeUInt16LE(one, 40 + index * 2));
  // Name, type, flags, address, place, size, link, info, alignment and entry size.
  const sections = [[1, 1, 6, address, places[0], text.length, 0, 0, 2, 0], [7, 2, 0, 0, places[1], symbols.length, 3, 1, 4, 16],
    [15, 3, 0, 0, places[2], strings.length, 0, 0, 1, 0], [23, 3, 0, 0, places[3], names.length, 0, 0, 1, 0],
    // It takes no place in the file.
    [33, 8, 3, address, places[3], 0, 0, 0, 4, 0]];
  sections.forEach((one, index) => one.forEach((value, field) => file.writeUInt32LE(value, table + (index + 1) * 40 + field * 4)));
  return file;
};
