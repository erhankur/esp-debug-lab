// Checks the reader of OpenOCD's logs. The lines of the C5 were recorded with debug level 4.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const OpenOcdLog = require('../web/openocd-log.js');

const small = [
  'Open On-Chip Debugger v0.12.0-esp32-20261216 (2026-12-16)',
  'Debug: 5 1 options.c:346 parse_cmdline_args(): ARGV[0] = "openocd"',
  'Debug: 9 3 command.c:152 script_debug(): command - init',
  "Info : 10 40 server.c:90 add_connection(): accepting 'telnet' connection on tcp/4444",
  'Debug: 11 1000 command.c:82 script_debug(): command - halt',
  'Debug: 12 1002 target.c:3278 handle_halt_command(): -',
  '\t\ta line that goes on',
  'Debug: 14 1035 riscv.c:3775 riscv_arch_state(): halted',
  'Debug: 15 9000 command.c:82 script_debug(): command - flash probe 0',
  'Warn : 16 9001 esp_flash.c:383 esp_algo_flash_get_mappings(): Failed to get flash maps (-9)!',
  'Error: 17 9004 core.c:291 get_flash_bank_by_num(): auto_probe failed',
];

test('the commands of a log have their times, and a failure is found', () => {
  const log = OpenOcdLog.read(`${small.join('\r\n')}\r\n`);
  assert.deepEqual(log.lines, small);
  assert.deepEqual([log.version, log.errors, log.warnings, log.timed, log.polled], ['v0.12.0-esp32-20261216 (2026-12-16)', 1, 1, true, false]);
  assert.deepEqual(log.commands.map(({ at, text, took, failed }) => [at, text, took, failed]), [[0, 'Start of OpenOCD', null, false], [4, 'halt', 35, false], [8, 'flash probe 0', 4, true]]);
  assert.equal(log.time[6], 1002, 'a line without a header has the time of the one before');
});

test('a command ends where OpenOCD was started again', () => {
  const log = OpenOcdLog.read([...small.slice(0, 8), small[0], 'Error: 3 2 a.c:1 b(): no device found'].join('\n'));
  assert.deepEqual(log.commands.map(({ text, took, failed }) => [text, took, failed]), [['Start of OpenOCD', null, false], ['halt', 35, false]]);
});
test('lines are found by text and by level', () => {
  const log = OpenOcdLog.read(small.join('\n'));
  assert.deepEqual(OpenOcdLog.find(log, 'FAILED'), [9, 10]);
  assert.deepEqual(OpenOcdLog.find(log, '(-9)', OpenOcdLog.warning), [9], 'signs are only signs');
  assert.deepEqual(OpenOcdLog.find(log, '', OpenOcdLog.error), [10]);
});

test('a log without times is read, and other files are refused', () => {
  const log = OpenOcdLog.read('Open On-Chip Debugger v0.12.0\nInfo : clock speed 24000 kHz\nError: no device found\n');
  assert.deepEqual([log.timed, log.commands.length, log.errors], [false, 0, 1]);
  assert.throws(() => OpenOcdLog.read('any text\nof another program'), /no log of OpenOCD/);
  assert.throws(() => OpenOcdLog.read(''), /no log of OpenOCD/);
});

test('the log of a real C5 at level 4 gives no durations', () => {
  const { log: lines } = JSON.parse(fs.readFileSync(path.join(__dirname, 'esp', 'c5-details.json'), 'utf8'));
  const log = OpenOcdLog.read(lines.map((one) => one.text).join('\n'));
  assert.ok(log.commands.some((one) => one.text === 'step'));
  assert.equal(log.polled, true);
  assert.ok(log.commands.every((one) => one.took === null));
});
