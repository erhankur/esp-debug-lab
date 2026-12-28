// Checks how the samples of a trace become a flame graph.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Profile = require('../web/profile.js');

const file = {
  shared: { frames: ['main', 'work', 'rest', 'tiny'].map((name) => ({ name })) },
  profiles: [{ samples: [[0], [0, 1], [0, 2], [0, 1, 2]], weights: [100, 600, 199, 100] }, { samples: [[3]], weights: [1] }],
};
const drawn = (...options) => Profile.layout(...options).map(({ node, row, from, width }) => [node.name, row, from, width].map((one) => (typeof one === 'number' ? Math.round(one * 1000) / 1000 : one)));

test('equal calls are one place, and each counts what is below it', () => {
  const tree = Profile.tree(file);
  assert.equal(tree.count, 1000);
  assert.equal(Profile.itself(tree.below.get('main')), 100);
  assert.equal(Profile.itself(tree.below.get('main').below.get('work')), 600);
  assert.deepEqual(drawn(tree), [['all', 0, 0, 1], ['main', 1, 0, 0.999], ['work', 2, 0, 0.7], ['rest', 3, 0, 0.1], ['rest', 2, 0.7, 0.199]], 'the narrow one is left out');
});

test('a chosen place takes the whole width, below its callers', () => {
  const work = Profile.tree(file).below.get('main').below.get('work');
  assert.deepEqual(drawn(work), [['all', 0, 0, 1], ['main', 1, 0, 1], ['work', 2, 0, 1], ['rest', 3, 0, 0.143]]);
});
