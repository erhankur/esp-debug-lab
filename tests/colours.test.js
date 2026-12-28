'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Colours = require('../web/colours.js');

const plain = (html) => html.replace(/<[^>]*>/g, '').replace(/&#(\d+);/g, (all, code) => String.fromCharCode(code));

test('colours never change a text', () => {
  for (const text of ['lw a5,-20(s0)', 'sw a4,0(a5) # 10000000 <A+0x1>', 'nop', 'j 8000001c <count>', '']) assert.equal(plain(Colours.instruction(text)), text);
  for (const name of ['a.c', 'a.S']) {
    const text = 'int a = 0x10; /* one\ntwo <b> */ char c = \'"\'; // "x"\n#include "print.h"\n    sw ra, 0(sp) # save & go\n"open\n/* x */ y /* z\n\n';
    assert.equal(Colours.source(text, name).map(plain).join('\n'), text);
  }
});

test('comments go over lines and registers get the colour of their kind', () => {
  assert.deepEqual(Colours.source('/* a\nb */ int c', 'a.c'), ['<i class="comment">/* a</i>', '<i class="comment">b */</i> <i class="keyword">int</i> c']);
  assert.match(Colours.instruction('lw a5,-20(s0)'), /class="argument">a5<.*class="literal">20<.*class="saved">s0</);
  assert.match(Colours.source('addi sp, t0, 1', 'a.S')[0], /class="special">sp<.*class="temporary">t0</);
});
