// Checks how the file an ELF file was built as is found. A small script stands in for objdump.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('an ELF file is found where it was built, only if the same file is there', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-place-'));
  t.after(() => { delete process.env.ESP_DEBUG_LAB_CROSS_PREFIX; fs.rmSync(folder, { recursive: true, force: true }); });
  const build = path.join(folder, 'my app');
  fs.mkdirSync(build);
  fs.writeFileSync(path.join(folder, 'x-objdump'), `#!/bin/sh
echo '    <1c>   DW_AT_comp_dir    : (indirect line string, offset: 0x1f): /IDF_BUILD'
echo '    <2c>   DW_AT_comp_dir    : (indirect string, offset: 0x2f): ${build}'
echo '    <3c>   DW_AT_comp_dir    : relative'
`, { mode: 0o755 });
  process.env.ESP_DEBUG_LAB_CROSS_PREFIX = path.join(folder, 'x-');
  delete require.cache[require.resolve('../server/program.js')];
  const { placeOf } = require('../server/program.js');
  const place = path.join(build, 'app.elf');
  const bytes = Buffer.from('the app');
  assert.equal(await placeOf('any', 'app.elf', bytes), null);
  fs.writeFileSync(place, 'not app');
  assert.equal(await placeOf('any', 'app.elf', bytes), null, 'another build of it counts');
  fs.writeFileSync(place, bytes);
  assert.equal(await placeOf('any', 'app.elf', bytes), place);
  assert.equal(await placeOf('any', '../my app/app.elf', bytes), place, 'only the name is used');
});
