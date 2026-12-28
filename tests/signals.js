// Compares the rebuilt signals of a recording with its decoded accesses. Both come from the
// same bytes, but by two ways.
'use strict';
const assert = require('node:assert/strict');
const EspSignals = require('../web/esp-signals.js');
const Scans = require('../web/scans.js');

const number = (levels) => (levels.includes(null) ? null : levels.reduceRight((sum, one) => sum * 2 + one, 0));

// Gives how many answers were compared.
exports.checkSignals = (recording, every = 1) => {
  let known = 0;
  for (const [index, item] of recording.items.entries()) {
    if (index % every !== 0) continue;
    const shift = EspSignals.scan(recording, index).filter((one) => one.state === (item.ir ? 11 : 4));
    assert.equal(shift.length, item.bits, `scan ${index}`);
    if (item.k !== 'access' && item.k !== 'fetch') continue;
    const part = (name, wire) => {
      const { from, size } = Scans.parts(item).find((one) => one.name === name);
      return number(shift.slice(from, from + size).map((one) => one[wire]));
    };
    const all = (wire) => ({ op: part('op', wire), data: part('data', wire), address: part('address', wire) });
    if (item.k === 'access') assert.deepEqual(all('tdi'), { op: item.op, data: item.data, address: item.address }, `access ${index}`);
    const answer = (Scans.answered(recording.items, index) ?? {}).answer;
    if (!answer) continue;
    assert.deepEqual(all('tdo'), answer, `the answer in scan ${index}`);
    ++known;
  }
  return known;
};
