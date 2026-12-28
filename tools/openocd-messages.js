// Collects from OpenOCD's source what stands behind its errors and warnings, and writes
// web/messages.json. For each message that is the function and the condition that prints it, its
// line in each release, and the table that names a code in it. OpenOCD and the flash stub have
// codes of their own.
// It only reads the repository, with git. Run it again when there is a new release.
//
//   node tools/openocd-messages.js ../openocd-esp32
'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const oldest = '20230921';
// The parts of OpenOCD that work with Espressif's chips.
const parts = [/^src\/(helper|server|rtos|transport)\//, /^src\/target\/(espressif|riscv|xtensa)\//, /^src\/target\/[a-z_]+\.c$/, /^src\/flash\/nor\/(core|tcl|esp)/, /^src\/jtag\/[a-z_]+\.c$/,
  /^src\/jtag\/drivers\/(bitq|esp|libusb|ftdi|mpsse|jlink|driver)/, /^src\/openocd\.c$/];
const foreign = /^src\/target\/(arm|cortex|aarch64|armv|adi|nds|avr|dsp|etm|etb|feroceon|fa5|hla|ls1|mem_ap|mips|or1k|stm8|xscale|quark|lakemont|x86|esirisc|trace|image|smp_a|testee|dragonite|embeddedice|oocd_trace|a64|a32|xpdma)/;

// Takes the comments out, and keeps every line where it is.
const bare = (source) => source.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\*[^]*?\*\/|\/\/.*/g, (one) => (one.startsWith('/') ? one.replace(/[^\n]/g, ' ') : one));
const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

// The place of the bracket that belongs to the one at `at`. The text has no strings.
function partner(text, at, step) {
  const [open, close] = { '(': '()', ')': ')(', '{': '{}', '}': '}{' }[text[at]];
  let depth = 0;
  for (let to = at; to >= 0 && to < text.length; to += step) {
    if (text[to] === open) depth++;
    else if (text[to] === close && --depth === 0) return to;
  }
  return -1;
}

// What has to be true for the statement at `at`, and the call whose result is asked for.
function condition(code, plain, at) {
  let from = at;
  for (;;) {
    const before = plain.slice(0, from).trimEnd();
    if (before.endsWith(')')) {
      const open = partner(plain, before.length - 1, -1);
      const word = /\b(\w+)\s*$/.exec(plain.slice(0, open));
      if (word?.[1] === 'if') {
        const test = oneLine(code.slice(open + 1, before.length - 1));
        const name = /^!?\(?([a-z_]\w*)\b/.exec(test)?.[1];
        const last = /(?:^|[;{}])([^;{}]*);\s*$/.exec(plain.slice(0, word.index));
        const call = last && code.slice(word.index - last[0].length + last[0].indexOf(last[1]), word.index).replace(/;\s*$/, '');
        const made = call && name && new RegExp(`\\b${name}\\s*=[^=].*\\(`, 's').test(call) ? oneLine(call.replace(/^\s*#.*$/gm, '')) : undefined;
        return { when: test, after: made };
      }
    }
    if (/\belse$/.test(before) || /\bcase\s[^:?;{}]*:$/.test(before) || /\bdefault:$/.test(before)) {
      const chosen = /\bcase\s+([^:?;{}]*):$/.exec(before);
      return chosen ? { when: `case ${oneLine(chosen[1])}` } : {};
    }
    // Statements before this one do not decide about it, unless they are blocks of their own.
    let depth = 0;
    let open = from - 1;
    for (; open >= 0; open--) {
      if (plain[open] === '}') depth++;
      else if (plain[open] === '{' && depth-- === 0) break;
    }
    if (open < 0) return {};
    const label = /\b(?:case\s+([^:?;{}]*)|default)\s*:(?:(?!\b(?:break|return|case|default)\b)[^{}])*$/.exec(plain.slice(open + 1, from));
    if (label?.[1]) return { when: `case ${oneLine(label[1])}` };
    // The body of a function begins at the start of a line.
    if (/(^|\n)$/.test(plain.slice(0, open))) return {};
    from = open;
  }
}

function read(source) {
  const code = bare(source);
  // The same length without what stands in strings, so that brackets can be counted.
  const plain = code.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, (one) => one[0] + '_'.repeat(one.length - 2) + one[0]);
  const functions = [...plain.matchAll(/^(?!#)(?:[A-Za-z_][^\n;={}]*?\b)?(\w+)\s*\([^;{}]*\)\s*\n\{/gm)].map((one) => ({ at: one.index, name: one[1] === 'COMMAND_HANDLER' || one[1] === 'COMMAND_HELPER' ? /\((\w+)/.exec(one[0])[1] : one[1] }));
  const lineAt = (at) => code.slice(0, at).split('\n').length;
  const found = [];
  for (const one of plain.matchAll(/\bLOG_(?:TARGET_)?(?:ERROR|WARNING)(?:_ONCE)?\s*\(/g)) {
    const open = one.index + one[0].length - 1;
    const inside = code.slice(open + 1, partner(plain, open, 1));
    // The text can be several strings with macros for the kind of a number between them.
    const text = /(?:^|,)\s*(?=\")((?:"(?:\\.|[^"\\])*"|\s+|(?:PRI|TARGET_)\w+)+)/.exec(inside)?.[1];
    if (!text) continue;
    const words = text.replace(/"((?:\\.|[^"\\])*)"|\s+|(\w+)/g, (_, part, macro) => part ?? (macro ? (macro.startsWith('PRI') ? 'd' : '%d') : '')).replace(/\\n$/, '').replace(/\\(.)/g, '$1');
    if (words.replace(/%[-+ #0-9.*]*(?:l|ll|z|h|hh)?[a-zA-Z]/g, '').replace(/[^A-Za-z]/g, '').length < 6) continue;
    const name = functions.findLast((it) => it.at < one.index)?.name;
    const numbers = inside.slice(inside.indexOf(text) + text.length);
    const { when, after } = condition(code, plain, one.index);
    const table = /MAP_RES/.test(when) ? 'map' : /\bret_?code\b/.test(numbers) ? 'stub' : /\b(ret|retval|res|result|err)\b/.test(numbers) ? 'openocd' : undefined;
    found.push({ text: words, name, when, after, table, line: lineAt(one.index) });
  }
  return found;
}

function codes(git, tag, file, form) {
  const text = git('show', `${tag}:${file}`);
  return Object.fromEntries([...text.matchAll(form)].map(([, name, value]) => [Number(value), name]));
}

function collect(folder) {
  const git = (...words) => execFileSync('git', ['-C', folder, ...words], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const tags = git('tag', '-l', 'v0.12.0-esp32-*').split('\n').filter((one) => /esp32-\d{8}$/.test(one) && one.slice(-8) >= oldest).sort();
  const messages = new Map();
  const seen = new Map(); // A file that did not change is read once.
  tags.forEach((tag, index) => {
    for (const row of git('ls-tree', '-r', tag, 'src').split('\n')) {
      const [, blob, file] = /blob (\w+)\t(.*\.c)$/.exec(row) ?? [];
      if (!file || foreign.test(file) || !parts.some((one) => one.test(file))) continue;
      if (!seen.has(blob)) seen.set(blob, read(git('cat-file', 'blob', blob)));
      for (const { line, ...one } of seen.get(blob)) {
        const key = JSON.stringify([file, one]);
        if (!messages.has(key)) messages.set(key, { file, ...one, lines: Array(tags.length).fill(0) });
        // The drivers have codes of libusb here.
        if (one.table === 'openocd' && file.includes('/drivers/')) delete messages.get(key).table;
        messages.get(key).lines[index] ||= line;
      }
    }
  });
  const latest = tags.at(-1);
  const negative = /^#define\s+(ERROR_\w+)\s+\((-\d+)\)/gm;
  const own = {};
  for (const file of git('ls-tree', '-r', '--name-only', latest, 'src').split('\n')) {
    // Codes of other kinds of targets reuse the same numbers.
    if (/\.h$/.test(file) && !foreign.test(file) && !/arm_adi|swd|arc|xscale|nand|pld/.test(file)) for (const [value, name] of Object.entries(codes(git, latest, file, negative))) own[value] ??= name;
  }
  const define = /^#define\s+(ESP_STUB_\w+)\s+\(?(-?(?:0x)?[0-9a-fA-F]+)\)?/gm;
  const before = codes(git, 'v0.12.0-esp32-20241016', 'contrib/loaders/flash/espressif/stub_flasher.h', /^#define\s+(ESP_STUB_ERR_\w+)\s+\((-\d+)\)/gm);
  const now = codes(git, latest, 'contrib/loaders/flash/espressif/include/esp_stub_err.h', define);
  const [list] = /ESP_STUB_MAP_RES_OK = 0,[^}]*/.exec(bare(git('show', `${latest}:contrib/loaders/flash/espressif/include/esp_stub.h`)));
  const map = Object.fromEntries([...list.matchAll(/ESP_STUB_MAP_RES_\w+/g)].map(([name], value) => [value, name]));
  return { notice: 'SPDX-License-Identifier: GPL-2.0-or-later. Made by tools/openocd-messages.js from the source of OpenOCD, whose authors hold the copyright. The license is in LICENSES/GPL-2.0-or-later.txt.', source: 'https://github.com/espressif/openocd-esp32/blob/', releases: tags.map((one) => one.slice(-8)), codes: { openocd: own, stub: { ...before, ...now }, map }, messages: [...messages.values()] };
}

if (require.main === module) {
  if (!process.argv[2]) {
    console.error('Name the folder of openocd-esp32.');
    process.exit(1);
  }
  const { messages, ...rest } = collect(process.argv[2]);
  const head = JSON.stringify(rest, null, 2).slice(0, -2);
  fs.writeFileSync(path.join(__dirname, '../web/messages.json'), `${head},\n  "messages": [\n${messages.map((one) => `    ${JSON.stringify(one)}`).join(',\n')}\n  ]\n}\n`);
  console.log(`${messages.length} messages from ${rest.releases.length} releases.`);
}
module.exports = { read };
