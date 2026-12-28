'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

const EspMap = require('../web/esp-map.js');

test('an address is refused only where it can never work, and questioned where nothing is known', () => {
  const verdict = (chip, action, address, bytes = 4) => Object.keys(EspMap.check(chip, action, address, bytes))[0] ?? 'fine';
  for (const [chip, action, address, expected, bytes] of [
    ['esp32c5', 'read', 0x40800000, 'fine'], ['esp32c5', 'write', 0x40800000, 'fine'], ['esp32c5', 'write', 0x60091000, 'fine'],
    ['esp32c5', 'write', 0x40000000, 'refuse'], ['esp32c5', 'write', 0x42000000, 'ask'], ['esp32c6', 'write', 0x42000000, 'refuse'],
    ['esp32c5', 'hw', 0x42000000, 'fine'], ['esp32c5', 'hw', 0x40000000, 'fine'], ['esp32c5', 'hw', 0x60091000, 'refuse'],
    ['esp32c5', 'sw', 0x40000000, 'refuse'], ['esp32c3', 'sw', 0x42000000, 'refuse'], ['esp32c5', 'sw', 0x42000000, 'fine'],
    ['esp32c5', 'read', 0x4085fffc, 'fine'], ['esp32c5', 'read', 0x4085fffc, 'ask', 8], ['esp32c5', 'read', 0x10, 'ask'], ['esp32c5', 'hw', 0x10, 'ask'],
    ['esp32c5', 'write', 0x4004fffc, 'refuse', 8], ['esp32c5', 'sw', 0x4085fffe, 'ask', 4],
    ['esp32p4', 'write', 0x48000000, 'fine'], ['esp32s31', 'write', 0x2f000000, 'fine'], ['esp32x9', 'write', 0x10, 'fine'],
  ]) assert.equal(verdict(chip, action, address, bytes), expected, `${chip} ${action} 0x${address.toString(16)}`);
});
