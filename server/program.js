// Reads what the page shows about an application, from the RISC-V objdump. The assembly,
// the symbols, and the C line of each instruction, if the ELF file has them.
'use strict';
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const prefixes = process.env.ESP_DEBUG_LAB_CROSS_PREFIX ? [process.env.ESP_DEBUG_LAB_CROSS_PREFIX]
  : ['riscv64-unknown-elf-', 'riscv32-unknown-elf-', 'riscv32-esp-elf-'];
const sourceName = /\.(c|h|s|cc|cpp|cxx|hpp|hh|hxx|inc|inl)$/i;
const maxSource = 1 << 20;

async function objdump(...options) {
  for (const prefix of prefixes) {
    try {
      return await new Promise((resolve, reject) => {
        execFile(`${prefix}objdump`, options, { timeout: 30000, maxBuffer: 1 << 28 },
          (error, output) => (error ? reject(error) : resolve(output)));
      });
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`objdump could not read this file. ${error.message}`);
    }
  }
  throw new Error(`ESP Debug Lab needs a RISC-V objdump on PATH. It looked for ${prefixes.map((one) => `${one}objdump`).join(', ')}.`);
}

// Turns the text of `objdump -d -l` into functions with their instructions.
function parseListing(text) {
  const functions = [];
  let file = null;
  let line = null;
  for (const row of text.split('\n')) {
    let found = /^([0-9a-f]{8}) <(.+)>:$/.exec(row);
    if (found) {
      functions.push({ name: found[2], address: parseInt(found[1], 16), code: [] });
      file = line = null;
      continue;
    }
    found = /^([0-9a-f]{8}):\t([0-9a-f ]+?)\s*\t(.*)$/.exec(row);
    if (found && functions.length > 0) {
      functions.at(-1).code.push({
        address: parseInt(found[1], 16), word: found[2].replaceAll(' ', ''), text: found[3].replaceAll('\t', ' ').trim(), file, line,
      });
      continue;
    }
    // A line that ends in a line number names the place of the instructions after it.
    // Line 0 is how the compiler says that an instruction has no line.
    found = /^(.+):(\d+)(?: \(discriminator \d+\))?$/.exec(row);
    if (found) {
      line = Number(found[2]) || null;
      file = line === null ? null : path.normalize(found[1]);
    }
  }
  return functions.filter((one) => one.code.length > 0);
}

function parseSymbols(text, outside = false) {
  const symbols = [];
  let file = null; // The symbols that only one source file knows come behind the name of that file.
  for (const row of text.split('\n')) {
    const found = /^([0-9a-f]{8}) (.{7}) (\S+)\t([0-9a-f]{8}) (?:\.hidden )?(.*)$/.exec(row);
    if (found?.[2][6] === 'f') file = found[5] || null;
    if (found && /^\S+$/.test(found[5]) && !/[df]/.test(found[2][5]) && (found[3] === '*ABS*') === outside && !found[5].startsWith('.')) {
      symbols.push({ name: found[5], address: parseInt(found[1], 16), size: parseInt(found[4], 16), object: found[2][6] === 'O', section: found[3], file: found[2][0] === 'l' ? file : null });
    }
  }
  return symbols;
}

// The path comes from the ELF file, so only a plain source file of modest size is read.
async function readSource(file) {
  const name = path.basename(file);
  if (!path.isAbsolute(file)) return { file, name, problem: 'The ELF file does not say in which folder it was compiled.' };
  if (!sourceName.test(name)) return { file, name, problem: 'The name is not that of a C, C++ or assembly source.' };
  try {
    const { size } = await fs.stat(file).then((stat) => (stat.isFile() ? stat : Promise.reject(new Error('not a file'))));
    if (size > maxSource) return { file, name, problem: 'The file is larger than 1 MB.' };
    return { file, name, text: await fs.readFile(file, 'utf8') };
  } catch {
    return { file, name, problem: 'It is not at the place where it was compiled.' };
  }
}

// Where this file lies, or null. A browser never says from which folder a file came, but the debug
// data of an ELF file names the folder it was built in. It counts only if the same file is there.
async function placeOf(elf, name, bytes) {
  const text = await objdump('--dwarf=info', '--dwarf-depth=1', elf).catch(() => '');
  const folders = new Set([...text.matchAll(/DW_AT_comp_dir\s*:(?: \(indirect[^)]*\):)? (.+)$/gm)].map(([, folder]) => folder.trim()));
  for (const folder of [...folders].filter(path.isAbsolute).slice(0, 50)) {
    const file = path.join(folder, path.basename(name));
    try {
      const stat = await fs.stat(file);
      if (stat.isFile() && stat.size === bytes.length && bytes.equals(await fs.readFile(file))) return file;
    } catch {
      // It is not in this folder.
    }
  }
  return null;
}

// The code that an ELF file puts into RAM, as its address and bytes, or null. Of several such
// parts it takes the largest. `isRam` tells whether some bytes are all in the RAM of the chip.
function codeInRam(file, isRam) {
  const table = file.readUInt32LE(32);
  const size = file.readUInt16LE(46);
  const parts = Array.from({ length: file.readUInt16LE(48) }, (_, index) => {
    const [type, flags, address, place, length] = [4, 8, 12, 16, 20].map((field) => file.readUInt32LE(table + index * size + field));
    return { type, flags, address, bytes: type === 1 ? file.subarray(place, place + length) : [] };
  });
  // Type 1 has bytes in the file, and the flag 4 stands for instructions.
  return parts.filter((one) => one.type === 1 && one.flags & 4 && one.bytes.length >= 4 && one.address % 4 === 0 && isRam(one.address, one.bytes.length))
    .sort((one, other) => other.bytes.length - one.bytes.length)[0] ?? null;
}

// The symbols of a large program, in the order of their addresses.
// With `outside`, only the names that the linker was told for places outside the program, such as in the ROM.
async function readSymbols(elf, outside = false) {
  return parseSymbols(await objdump('-t', elf), outside).filter((one) => outside || one.size > 0).sort((one, other) => one.address - other.address);
}

// Where the thing with this name is. A program can have several, such as static variables of
// different files, and then nobody can say which one is meant. It is null if there is none.
function addressOf(symbols, name) {
  const found = [...new Set(symbols.filter((one) => one.name === name).map((one) => one.address))];
  if (found.length > 1) throw new Error(`The program has ${found.length} things with the name ${name}, at ${found.slice(0, 8).map((one) => `0x${one.toString(16).padStart(8, '0')}`).join(', ')}. Type the address of the one you mean.`);
  return found[0] ?? null;
}

// The function around one address, with its source files. A whole application is far too
// long for a page, so only this part is read. It is null if the file has no such code.
async function readFunction(elf, symbols, address) {
  const symbol = symbols.findLast((one) => one.address <= address && address < one.address + one.size);
  if (!symbol) return null;
  const end = symbol.address + Math.min(symbol.size, 1 << 16);
  const code = parseListing(await objdump('-d', '-l', `--start-address=${symbol.address}`, `--stop-address=${end}`, elf)).flatMap((one) => one.code);
  if (!code.some((one) => one.address === address)) return null;
  // The compiler puts small functions of other files, mostly headers, into this one.
  const files = [...new Set(code.map((one) => one.file).filter(Boolean))].slice(0, 20);
  return { name: symbol.name, address: symbol.address, code, sources: await Promise.all(files.map(readSource)) };
}

// The code of all these calls, as functions with only the source lines that they need. Each call gets the
// address of its function as `code`, and `at` for the instruction. The callers have a return address, so
// they stand one instruction before it. What comes from the hardware trace has the exact place. A call without `at` has code that is too much for the page.
async function readCalls(elf, symbols, tasks) {
  const most = 60; // Functions. A crash with more has the same ones of FreeRTOS again and again.
  const wanted = new Map();
  for (const { frames, trail = {} } of tasks) {
    const calls = frames.map((frame, index) => ({ frame, near: frame.pc - (index ? 1 : 0) }));
    for (const { frame, near } of [...calls, ...Object.values(trail).flat().map((one) => ({ frame: one, near: one.pc }))]) {
      const symbol = symbols.findLast((one) => one.address <= near && near < one.address + one.size);
      if (!symbol) continue;
      frame.code = symbol.address;
      if (!wanted.has(symbol.address) && wanted.size === most) continue;
      wanted.set(symbol.address, [...wanted.get(symbol.address) ?? [], { frame, near }]);
    }
  }
  const functions = [];
  const all = [...wanted];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let next = all.shift(); next; next = all.shift()) {
      const [address, calls] = next;
      const found = await readFunction(elf, symbols, address).catch(() => null);
      if (!found) {
        // It is a name in the data and no function.
        for (const { frame } of calls) delete frame.code;
        continue;
      }
      for (const { frame, near } of calls) {
        const at = found.code.findLast((one) => one.address <= near);
        if (near < at.address + at.word.length / 2) frame.at = at.address;
        if (!frame.file && at.line) Object.assign(frame, { file: at.file, line: at.line });
      }
      const needed = (file) => new Set(found.code.filter((one) => one.file === file && one.line).flatMap(({ line }) => [line - 3, line - 2, line - 1, line]));
      functions.push({ ...found, sources: found.sources.map((one) => {
        if (one.text === undefined) return one;
        const lines = needed(one.file);
        return { ...one, text: one.text.split('\n').map((text, index) => (lines.has(index + 1) ? text : '')).join('\n').trimEnd() };
      }) });
    }
  }));
  return functions;
}

// The instructions that store to the variable at an address, as calls for readCalls, or those that take its address if
// there are none. What reaches it only through a pointer is not among them.
async function readStores(elf, variable) {
  const [stores, others] = [[], []];
  let within = null;
  for (const line of (await objdump('-d', elf)).split('\n')) {
    within = /^[0-9a-f]+ <(.+)>:$/.exec(line)?.[1] ?? within;
    const [, pc, what, to, offset = '0'] = /^\s*([0-9a-f]+):\t[^\t]*\t(\S+)\t.*# ([0-9a-f]+) <[^>+]+(?:\+0x([0-9a-f]+))?>$/.exec(line) ?? [];
    if (parseInt(to, 16) - parseInt(offset, 16) !== variable) continue;
    const place = { pc: parseInt(pc, 16), name: within, file: null, line: null };
    if (/^(c\.)?s[bhw]$/.test(what)) stores.push(place);
    else if (/^(c\.)?addi$|^mv$/.test(what)) others.push(place);
  }
  return stores.length ? stores : others;
}

// The instruction in each word, or null if objdump has no name for it. The words need not
// belong together, so each stands apart from the next. A word can also hold two short ones.
async function readInstructions(words) {
  const apart = 8;
  const bytes = Buffer.alloc(words.length * apart);
  words.forEach((word, index) => {
    bytes.writeUInt32LE(word, index * apart);
    bytes.writeUInt32LE(0x00010001, index * apart + 4); // Two short instructions that do nothing.
  });
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'esp-debug-lab-words-'));
  let listing;
  try {
    const file = path.join(folder, 'words.bin');
    await fs.writeFile(file, bytes);
    listing = await objdump('-D', '-z', '-b', 'binary', '-m', 'riscv:rv32', file);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
  const found = new Map();
  for (const row of listing.split('\n')) {
    const [, address, , text] = /^\s*([0-9a-f]+):\t([0-9a-f ]+?)\s*\t(.*)$/.exec(row) ?? [];
    if (address !== undefined) found.set(parseInt(address, 16), instructionText(text, parseInt(address, 16)));
  }
  return words.map((word, index) => {
    const long = (word & 3) === 3;
    // The upper half begins a long instruction, whose rest is not in this word.
    if (!long && (word >>> 16 & 3) === 3) return null;
    const first = found.get(index * apart) ?? null;
    if (long || first === null || first === 'ebreak') return first;
    const second = found.get(index * apart + 2) ?? null;
    return second && `${first}; ${second}`;
  });
}

// Words stand at invented addresses here, so a jump is shown by its distance.
function instructionText(row, address) {
  const text = row.replace(/\s*(<.*>)?\s*(#.*)?$/, '').replaceAll('\t', ' ').trim();
  if (text.startsWith('.') || text === 'unimp') return null;
  return text.replace(/^((?:j|jal|b(?:eq|ne|lt|ge|gt|le)u?z?)\b.*?)0x([0-9a-f]+)$/, (_, before, target) => {
    const distance = (parseInt(target, 16) - address) | 0;
    return `${before}pc${distance < 0 ? '-' : '+'}${Math.abs(distance)}`;
  });
}

module.exports = { addressOf, codeInRam, placeOf, readCalls, readInstructions, readFunction, readStores, readSymbols, parseListing, readSource };
