'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (...names) => fs.readFileSync(path.join(__dirname, '..', ...names), 'utf8');

test('the README files show every picture, and only pictures that are there', () => {
  const shown = [['README.md', 'images/'], ['images/README.md', '']].flatMap(([file, folder]) => [...read(file).matchAll(/!\[[^\]]+\]\(([^)]+)\)/g)].map(([, name]) => name.slice(folder.length)));
  assert.deepEqual(shown.sort(), fs.readdirSync(path.join(__dirname, '..', 'images')).filter((name) => /\.(gif|png)$/.test(name)).sort());
});

test('the pictures of the README only click what the page has', () => {
  const demo = read('tools', 'demo.js');
  const page = read('web', 'index.html');
  const ids = [...demo.matchAll(/(?:one|quiet|row)\('#([\w-]+)|getElementById\(["']([\w-]+)["']\)/g)].map((one) => one[1] ?? one[2]);
  assert.ok(ids.length > 15, 'the script is written in another way now');
  // The page draws the wave itself, and the script adds its own pointer, ring and words.
  assert.deepEqual([...new Set(ids)].filter((id) => !/^(wave|demo-.*)$/.test(id) && !page.includes(`id="${id}"`)), []);
  const views = [...demo.matchAll(/\[(data-(?:do|view|trace|cache|memory))="?([\w ]+)"?\]/g)];
  assert.deepEqual(views.filter(([, name, value]) => !page.includes(`${name}="${value}"`)).map(([all]) => all), []);
});
