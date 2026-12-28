'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (...names) => fs.readFileSync(path.join(__dirname, '..', ...names), 'utf8');

test('the pictures of the README only click what the page has', () => {
  const demo = read('tools', 'demo.js');
  const page = read('web', 'index.html');
  const ids = [...demo.matchAll(/(?:one|quiet|row)\('#([\w-]+)|getElementById\(["']([\w-]+)["']\)|load\('([\w-]+)'/g)].map((one) => one[1] ?? one[2] ?? one[3]);
  assert.ok(ids.length > 20, 'the script is written in another way now');
  // The page draws the wave itself, and the script adds its own pointer, ring and words.
  assert.deepEqual([...new Set(ids)].filter((id) => !/^(wave|demo-.*)$/.test(id) && !page.includes(`id="${id}"`)), []);
  const views = [...demo.matchAll(/\[(data-(?:do|view|trace|cache))="?([\w ]+)"?\]/g)];
  assert.deepEqual(views.filter(([, name, value]) => !page.includes(`${name}="${value}"`)).map(([all]) => all), []);
});
