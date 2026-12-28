// Checks what is said about known problems. The logs here were written for the tests.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');

const folder = path.join(__dirname, '../web');
const explain = require('../web/explain.js');
const book = JSON.parse(fs.readFileSync(path.join(folder, 'problems.json'), 'utf8'));

const data = JSON.parse(fs.readFileSync(path.join(folder, 'messages.json'), 'utf8'));
const find = require('../web/messages.js')(data);
const readSdkconfig = require('../web/sdkconfig.js');
const { read: collect } = require('../tools/openocd-messages.js');

const start = (release) => `Open On-Chip Debugger v0.12.0-esp32-${release} (2026-01-01)`;
const ids = Object.fromEntries(Object.entries(book.ids).map(([id, chip]) => [chip, id]));
const tap = (chip) => `Info : JTAG tap: ${chip}.tap0 tap/device found: 0x${ids[chip] ?? '120034e5'}`;
const read = (...lines) => explain(lines.join('\n'), book);
const lost = (found) => found.others.map((one) => one.at);
const names = (found) => found.problems.map((one) => one.problem.id);

test('the first error is explained, and the ones after it only follow', () => {
  const found = read(start('20251215'), tap('esp32c3'), 'Warn : Failed to get flash maps (-9)!', 'Warn : Failed to read flash size!', 'Warn : Failed to get flash mappings (-4)!', 'Error: Failed to probe flash, size 0 KB', 'Error: auto_probe failed', 'Error: something new');
  assert.deepEqual([found.chip, found.release, names(found), found.problems[0].at, found.problems[0].also, lost(found)], ['esp32c3', '20251215', ['flash-size'], 2, [3, 4, 5, 6], [7]]);
});

test('a breakpoint too many is told beside one that flash did not take', () => {
  assert.deepEqual(names(read('Error: Failed to write breakpoint instruction', "Error: can't add breakpoint: unknown reason", "Error: can't add breakpoint: resource not available")), ['breakpoint-flash', 'breakpoint-count']);
});

test('causes of another chip and causes that the release has fixed are left out', () => {
  const issues = (release, chip) => read(start(release), tap(chip), 'Warn : Failed to get flash maps (-9)!').problems[0].causes.map((one) => one.issues[0]);
  assert.deepEqual(issues('20251215', 'esp32c3'), [389, 393]);
  assert.deepEqual(issues('20260304', 'esp32c3'), [393]);
  assert.deepEqual(issues('20241016', 'esp32s3'), [334, 366]);
  assert.deepEqual(issues('20260702', 'esp32s3'), [366]);
  assert.equal(read('Warn : Failed to get flash maps (-9)!').problems[0].causes.length, 4, 'nothing is known about the chip');
});

test('a USB error can be ignored if a chip was opened after it, but only in the same run', () => {
  const error = 'Error: libusb_open() failed with LIBUSB_ERROR_NOT_SUPPORTED';
  const late = read(start('20220706'), error, tap('esp32s3'), 'Error: auto_probe failed');
  assert.deepEqual([late.problems[0].harmless, late.problems[0].also, lost(late)], [true, [], [3]]);
  const twice = read(start('20220706'), error, 'Error: esp_usb_jtag: could not find or open device!', start('20220706'), tap('esp32s3'));
  assert.deepEqual([names(twice), twice.problems[0].harmless, twice.problems[0].also], [['usb-driver'], false, [2]]);
  assert.deepEqual(names(read(start('20261216'), 'Error: esp_usb_jtag: could not find or open device!')), ['usb-builtin']);
});

test('the registers after a crash are not errors of their own', () => {
  assert.deepEqual(lost(read('Error: [esp32c3] a0 = 0x78', 'Error: s11 = 0x14', 'Error: something new = 0x1 here')), [2]);
});

test('an old release prints two errors for one failure', () => {
  const found = read('Error: Failed to get flash maps (-1)!', 'Error: Failed to get flash size!', 'Error: auto_probe failed');
  assert.deepEqual([names(found), found.problems[0].also], [['flash-helper'], [1, 2]]);
});

test('old and new releases say the same with other words', () => {
  for (const [line, id] of [
    ['Error: Failed to get flash maps (4294967290)!', 'flash-app'],
    ['Warn : Failed to get flash maps (-8)!', 'flash-app'],
    ['Warn : Failed to get flash maps, result code 0x4!', 'flash-app'],
    ['Warn : Failed to get flash maps, result code 0x1!', 'flash-size'],
    ['Error: Failed to get flash maps (4294967295)!', 'flash-helper'],
    ['Error: libusb_get_string_descriptor_ascii() failed with -9', 'usb-pipe'],
  ]) assert.deepEqual(names(read(line)), [id], line);
  assert.deepEqual(names(read('Warn : Failed to get flash maps, result code 0x3!')), [], 'the table could not be read, which is something else');
});

test('a general error gives way to the more exact one after it', () => {
  const found = read('Error: timed out while waiting for target halted', 'Error: xtensa_wait_algorithm: not halted 0, pc 0x4000c2f6, ps 0x60025', 'Error: Failed to wait algorithm (-302)!', 'Error: Algorithm run failed (-302)!', 'Warn : Failed to get flash mappings (-302)!');
  assert.deepEqual([names(found), found.problems[0].at, found.problems[0].also], [['stub-run'], 0, [1, 2, 3, 4]]);
  assert.deepEqual(names(read('Error: Target not halted', 'Error: Target not halted')), ['not-halted']);
});

test('each run in a log has its own chip and release', () => {
  const error = 'Warn : Failed to get flash maps (-9)!';
  const found = read(start('20251215'), tap('esp32c3'), error, start('20260702'), tap('esp32s3'), error);
  assert.deepEqual(found.problems.map((one) => one.causes.map((cause) => cause.issues[0])), [[389, 393], [366]]);
});

const level3 = [start('20241016'), tap('esp32s3'), 'Info : 5 5 target.c:699 target_examine_one(): [esp32s3.cpu0] Examination succeed', 'Info : 6 6 target.c:699 target_examine_one(): [esp32s3.cpu1] Examination succeed',
  'Debug: 7 7 esp_algorithm.c:632 esp_algorithm_load_func_image(): Stub loaded in 90.5 ms', 'Debug: 8 8 esp_algorithm.c:166 esp_algorithm_run_image(): Algorithm start @ 0x4038cb70, stack 768 bytes @ 0x3fca03d4', 'Debug: 9 9 esp_algorithm.c:210 esp_algorithm_run_image(): Got algorithm RC 0x0',
  "Info : 10 10 server.c:91 add_connection(): accepting 'gdb' connection on tcp/3333",
  'Debug: 11 11 esp_algorithm.c:632 esp_algorithm_load_func_image(): Stub loaded in 165.7 ms', 'Debug: 12 12 esp_algorithm.c:166 esp_algorithm_run_image(): Algorithm start @ 0x4038cb70, stack 768 bytes @ 0x3fca03d4'];

test('the steps that worked are told from the lines that prove them', () => {
  const [good] = read(...level3, 'Debug: 13 13 esp_algorithm.c:210 esp_algorithm_run_image(): Got algorithm RC 0x0', 'Warn : 14 14 esp_flash.c:383 esp_algo_flash_get_mappings(): Failed to get flash maps (-9)!', "Error: 15 15 server.c:95 add_connection(): attempted 'gdb' connection rejected").problems;
  assert.equal(good.headline, 'GDB could not connect, because OpenOCD could not read the size of the flash chip');
  assert.deepEqual(good.steps.map((one) => one.at), [1, 2, 3, 7, 8, 9, 10], 'the first use of the helper is not part of this one');
  assert.match(good.steps[4].text, /in 165\.7 ms/);
  assert.equal(good.brief, false);
  // The helper did not come back, so nothing says that it did.
  const [stuck] = read(...level3, 'Error: 13 13 esp_algorithm.c:207 esp_algorithm_run_image(): Algorithm run failed (-302)!').problems;
  assert.deepEqual([stuck.headline, stuck.steps.at(-1).text], ['The flash helper did not finish', 'The helper was started.']);
  // A log of level 2 has no steps of the helper, and none are made up.
  const [brief] = read(start('20241016'), tap('esp32s3'), 'Warn : Failed to get flash maps (-9)!').problems;
  assert.deepEqual([brief.steps.length, brief.brief], [1, true]);
});

test('a RISC-V chip tells the same story, and says only once that it was examined', () => {
  const [found] = read(start('20251215'), tap('esp32c3'), 'Info : [esp32c3] Examined RISC-V core', 'Info : [esp32c3]  XLEN=32, misa=0x40101104', 'Info : [esp32c3] Examination succeed',
    'Debug: 7 7 esp_algorithm.c:632 esp_algorithm_load_func_image(): Stub loaded in 90.5 ms', 'Debug: 9 9 esp_algorithm.c:210 esp_algorithm_run_image(): Got algorithm RC 0x0', 'Warn : 9 9 esp_flash.c:385 esp_algo_flash_get_mappings(): Failed to get flash maps (-9)!').problems;
  assert.deepEqual(found.steps.map((one) => one.at), [1, 2, 5, 6]);
});

test('the source tells what a code means and what prints a line', () => {
  const said = (line, release = '20241016') => explain([start(release), line], book, find);
  const { origin } = said('Warn : 14 14 esp_flash.c:383 esp_algo_flash_get_mappings(): Failed to get flash maps (-9)!').problems[0];
  assert.match(explain.code(origin), /helper reported -9, which is ESP_STUB_ERR_FLASH_SIZE\. The helper could not/);
  assert.match(origin.link, /blob\/v0\.12\.0-esp32-20241016\/src\/flash\/nor\/esp_flash\.c#L383$/);
  // The same number is another code if OpenOCD itself gives it.
  assert.equal(said('Warn : Failed to get flash mappings (-4)!').others.length + said('Warn : Failed to get flash mappings (-4)!').problems.length, 1);
  assert.equal(find('Warn : Failed to get flash mappings (-4)!', '20241016', true).code.name, 'ERROR_FAIL');
  assert.equal(find('Error: Failed to get flash maps (4294967290)!', '20230921', true).code.name, 'ESP_STUB_ERR_INVALID_IMAGE');
  assert.equal(find('Warn : Failed to get flash maps, result code 0x4!', '20260702', true).code.name, 'ESP_STUB_MAP_RES_UNKNOWN_PARTITION_MAGIC');
  // An error that no entry knows, from a log of level 2.
  const [other] = said("Error: Don't have the number of threads in FreeRTOS!").others;
  assert.equal(explain.place(other.origin), 'freertos_update_threads() in src/rtos/FreeRTOS.c prints this when rtos->symbols[FREERTOS_VAL_UX_CURRENT_NUMBER_OF_TASKS].address == 0.');
  assert.match(other.origin.link, /FreeRTOS\.c#L947$/);
  // Three functions print this one, and a build between two releases has lines of its own.
  assert.match(explain.place(find('Error: auto_probe failed', '20241016', true)), /^3 functions/);
  assert.equal(find('Error: Failed to probe flash, size 0 KB', '20241016', false).link, null);
  assert.equal(find('Error: nobody prints this', '20241016', true), null);
});

test('the condition of a message is read from C', () => {
  const [plain, braces, chosen, otherwise] = collect(`
static int look(struct target *target)
{
	int ret = 0;
	/* if (wrong) { */
	ret = probe(target,
		"a ) b");
	if (ret != ERROR_OK)
		LOG_ERROR("Could not look " "(%" PRId32 ")!", ret);
	if (one && (two || three)) {
		start();
		LOG_TARGET_WARNING(
			target,
			"Something is in the way");
	}
	switch (kind) {
	case KIND_A:
		LOG_ERROR("This kind does not work");
		break;
	}
	if (fine)
		return 0;
	else
		LOG_ERROR("Nothing worked here");
}
`);
  assert.deepEqual(plain, { text: 'Could not look (%d)!', name: 'look', when: 'ret != ERROR_OK', after: 'ret = probe(target, "a ) b")', table: 'openocd', line: 9 });
  assert.equal(braces.text, 'Something is in the way');
  assert.deepEqual([braces.when, chosen.when, otherwise.when], ['one && (two || three)', 'case KIND_A', undefined]);
});

const settings = (more = '') => readSdkconfig(`# comment\nCONFIG_IDF_TARGET="esp32c6"\nCONFIG_ESPTOOLPY_FLASHSIZE="2MB"\nCONFIG_ESPTOOLPY_FLASHMODE_DIO=y\nCONFIG_ESPTOOLPY_FLASHMODE="dio"\nCONFIG_PARTITION_TABLE_OFFSET=0x8000\nCONFIG_ESP_WIFI_PASSWORD="secret"\n${more}`);

test('only the settings that are needed are read from an sdkconfig', () => {
  assert.deepEqual(settings(), { trace: null, target: 'esp32c6', secure: null, cores: null, sleep: null, protection: null, flashSize: '2MB', flashMode: 'DIO', octal: 'off', partitionTable: '0x8000' });
  // ESP-IDF writes dio for QIO as well, so another line counts.
  const other = readSdkconfig('CONFIG_IDF_TARGET="esp32s3"\r\nCONFIG_ESPTOOLPY_FLASH_MODE_AUTO_DETECT=y\r\nCONFIG_ESPTOOLPY_FLASHMODE_QIO=y\r\nCONFIG_ESPTOOLPY_FLASHMODE="dio"\r\n# CONFIG_ESPTOOLPY_OCT_FLASH is not set\r\n');
  assert.deepEqual(other, { trace: null, target: 'esp32s3', secure: null, cores: null, sleep: null, protection: null, flashSize: null, flashMode: 'QIO', octal: null, partitionTable: null });
  assert.throws(() => readSdkconfig('Error: something else'), /no sdkconfig/);
  const set = (...names) => settings(names.map((one) => `CONFIG_ESP_RISCV_TRACE_${one}=y\n`).join('')).trace;
  assert.deepEqual([set(), settings('# CONFIG_ESP_RISCV_TRACE_ENABLE is not set\n').trace, set('ENABLE'), set('ENABLE', 'OPENOCD'), set('ENABLE', 'OPENOCD', 'AUTOSTART')], [null, 'off', 'alone', 'openocd', 'app']);
  assert.equal(settings('CONFIG_ESPTOOLPY_OCT_FLASH=y\n# CONFIG_ESPTOOLPY_OCT_FLASH is not set\n').octal, 'off');
});

test('an sdkconfig puts the causes that fit first and those that do not last', () => {
  const look = (config, ...lines) => explain(lines, book, undefined, config);
  const stub = [start('20230921'), tap('esp32c6'), 'Error: Algorithm run failed (-302)!'];
  const small = look(settings(), ...stub).problems[0].causes;
  assert.deepEqual([small[0].issues, small[0].fits], [[315], true]);
  assert.match(small[0].setting, /fits this\. It has a flash size of 2MB\./);
  const large = look(settings('CONFIG_ESPTOOLPY_FLASHSIZE="4MB"'), ...stub).problems[0].causes;
  assert.deepEqual([large.at(-1).issues, large.at(-1).fits, large.length], [[315], false, small.length]);
  const moved = look(settings('CONFIG_PARTITION_TABLE_OFFSET=0xa000'), tap('esp32c6'), 'Warn : Failed to get flash maps (-6)!').problems[0].causes;
  assert.match(moved[0].setting, /the partition table at 0xa000/);
  // At the usual place the app can still be another one, so that rules nothing out.
  assert.ok(look(settings(), tap('esp32c6'), 'Warn : Failed to get flash maps (-6)!').problems[0].causes.every((one) => one.fits === undefined));
});

test('security, cores, sleep and memory protection are read from an sdkconfig', () => {
  const look = (name, ...lines) => settings(lines.map((one) => `CONFIG_${one}\n`).join(''))[name];
  assert.equal(look('secure', 'SECURE_BOOT=y'), 'secure boot without CONFIG_SECURE_BOOT_ALLOW_JTAG');
  assert.equal(look('secure', 'SECURE_BOOT=y', 'SECURE_FLASH_ENC_ENABLED=y'), 'secure boot and flash encryption without CONFIG_SECURE_BOOT_ALLOW_JTAG');
  assert.equal(look('secure', 'SECURE_FLASH_ENC_ENABLED=y', 'SECURE_BOOT_ALLOW_JTAG=y'), null);
  assert.equal(look('cores', 'FREERTOS_UNICORE=y'), 'one core');
  assert.equal(settings('# CONFIG_FREERTOS_UNICORE is not set\n').cores, 'all cores');
  assert.equal(look('sleep', 'PM_ENABLE=y'), null, 'power management alone does not sleep');
  assert.equal(look('sleep', 'PM_ENABLE=y', 'FREERTOS_USE_TICKLESS_IDLE=y'), 'on');
  assert.equal(look('sleep', 'PM_ENABLE=y', 'FREERTOS_USE_TICKLESS_IDLE=y', 'USJ_NO_AUTO_LS_ON_CONNECTION=y'), null);
  for (const name of ['ESP_SYSTEM_MEMPROT', 'ESP_SYSTEM_MEMPROT_FEATURE', 'ESP32C3_MEMPROT_FEATURE']) assert.equal(look('protection', `${name}=y`), 'on');
  assert.equal(settings('# CONFIG_ESP_SYSTEM_MEMPROT is not set\n').protection, 'off');
});

// Both logs are from an ESP32-C5 whose app goes to light sleep.
test('an app that sleeps is the first cause when the USB port of the chip is gone', () => {
  const sleeps = readSdkconfig('CONFIG_IDF_TARGET="esp32c5"\nCONFIG_PM_ENABLE=y\nCONFIG_FREERTOS_USE_TICKLESS_IDLE=y\n');
  const wakes = readSdkconfig('CONFIG_IDF_TARGET="esp32c5"\n# CONFIG_PM_ENABLE is not set\n');
  const lost = [tap('esp32c5'), 'Error: libusb_bulk_write error: LIBUSB_ERROR_IO', "Error: libusb_get_string_descriptor_ascii() failed with 'LIBUSB_ERROR_IO'",
    'Error: esp_usb_jtag: device not found!', 'Error: esp_usb_jtag: failed to revive USB device!', 'Error: missing data from bitq interface',
    "Error: 'dtmcs' scan failed on TAP esp32c5.tap1, error code = -104", 'Error: [esp32c5] polling failed!'];
  const silent = [start('20260831'), 'Error: [esp32c5] Unsupported DTM version: -1', 'Error: [esp32c5] Could not identify target type.'];
  for (const [log, id] of [[lost, 'usb-lost'], [silent, 'examine']]) {
    const found = explain(log, book, undefined, sleeps);
    assert.deepEqual([names(found), found.others.length], [[id], 0]);
    assert.match(found.problems[0].causes[0].cause, /sleep/);
    assert.match(found.problems[0].causes[0].setting, /^Your sdkconfig fits this\. It has automatic light sleep turned on\.$/);
    // An app can go to sleep by itself, so its settings rule nothing out.
    assert.ok(explain(log, book, undefined, wakes).problems[0].causes.every((one) => one.fits === undefined));
  }
});

test('settings for security, cores and memory protection put their cause first', () => {
  const look = (target, more, ...lines) => explain(lines, book, undefined, readSdkconfig(`CONFIG_IDF_TARGET="${target}"\n${more}\n`)).problems[0].causes;
  const wires = [`Info : JTAG tap: esp32c3.tap0`, 'Error: JTAG scan chain interrogation failed: all ones'];
  assert.match(look('esp32c3', 'CONFIG_SECURE_BOOT=y', ...wires)[0].setting, /It has secure boot without CONFIG_SECURE_BOOT_ALLOW_JTAG\./);
  // An earlier app can have turned JTAG off for good.
  assert.ok(look('esp32c3', '# CONFIG_SECURE_BOOT is not set', ...wires).every((one) => one.fits === undefined));
  const second = [tap('esp32s3'), 'Error: [esp32s3.cpu1] Examination failed'];
  assert.match(look('esp32s3', 'CONFIG_FREERTOS_UNICORE=y', ...second)[0].setting, /It has FreeRTOS on one core\./);
  assert.equal(look('esp32s3', '# CONFIG_FREERTOS_UNICORE is not set', ...second).at(-1).fits, false);
  const helper = (release) => look('esp32c3', 'CONFIG_ESP_SYSTEM_MEMPROT_FEATURE=y', start(release), tap('esp32c3'), 'Error: Algorithm run failed (-4)!')[0];
  assert.deepEqual([helper('20210902').issues, helper('20210902').fits, helper('20211111').fits], [[183], true, undefined]);
});

test('the reset of a protected app is explained when GDB connects', () => {
  const found = explain([tap('esp32c5'), "Info : accepting 'gdb' connection on tcp/3333", 'Memory protection is enabled. Reset target to disable it...', 'Info : [esp32c5] Reset cause (24) - (JTAG CPU reset)'], book);
  assert.deepEqual(found.problems.map((one) => [one.problem.id, one.harmless]), [['protection', true]]);
});

test('an sdkconfig of another chip is not used, and too much flash is noticed', () => {
  const other = explain([start('20230921'), tap('esp32h2'), 'Error: Algorithm run failed (-302)!'], book, undefined, settings());
  assert.match(other.notes[0].text, /for the esp32c6, but the chip is an esp32h2/);
  assert.ok(other.problems[0].causes.every((one) => one.setting === undefined));
  const found = "Info : Auto-detected flash bank 'esp32c6.flash' size 4096 KB";
  assert.match(explain([tap('esp32c6'), found], book, undefined, settings('CONFIG_ESPTOOLPY_FLASHSIZE="8MB"')).notes[1].text, /built for 8MB of flash, but OpenOCD found only 4MB/);
  const same = explain([tap('esp32c6'), found], book, undefined, settings()).notes;
  assert.deepEqual([same.length, same[0].fits], [1, true]);
});

test('the ID in the log tells the chip, whatever the board file says', () => {
  const found = (name, id) => `Info : JTAG tap: ${name}.tap0 tap/device found: ${id} (mfg: 0x612 (Espressif Systems), part: 0x0005, ver: 0x1)`;
  const look = (line, config = settings()) => explain([line], book, undefined, config);
  const wrong = look(found('esp32c6', '0x10005c25'));
  assert.equal(wrong.chip, 'esp32c3');
  assert.deepEqual(wrong.notes.map((one) => one.text), ['OpenOCD was started for the esp32c6, but the chip is an esp32c3. Start it with a board file of the esp32c3.', 'The sdkconfig is for the esp32c6, but the chip is an esp32c3. So the sdkconfig is not used.']);
  assert.equal(look(found('esp32c6', '0x10005c25'), null).notes.length, 1);
  assert.deepEqual(look(found('esp32c6', '0x0000dc25')).notes, [{ fits: true, text: 'The chip is an esp32c6, as in the sdkconfig.' }]);
  // ESP32, S2 and S3 have the same ID.
  assert.match(look(found('esp32s3', '0x120034e5')).notes[0].text, /started for the esp32s3\. One of them is wrong/);
  assert.match(look('Error: nothing').notes[0].text, /does not name its chip/);
});

test('missing FreeRTOS symbols matter only when they are missing again', () => {
  const [gdb, none] = ["Info : accepting 'gdb' connection on tcp/3333", 'Warn : No symbols for FreeRTOS!'];
  const look = (...lines) => explain([tap('esp32c3'), ...lines], book).problems;
  assert.deepEqual(look(gdb, none).map((one) => [one.problem.id, one.harmless]), [['symbols', true]]);
  assert.equal(look(gdb, none, gdb, none)[0].harmless, true);
  assert.equal(look(gdb, none, gdb, none, none)[0].harmless, false);
  // It never hides why GDB was turned away.
  const failed = look(gdb, none, none, 'Error: Failed to probe flash, size 0 KB', 'Error: auto_probe failed');
  assert.deepEqual(failed[0].also, [3]);
});

// These lines are from an ESP32-C5, once with the board file of another chip.
test('the wrong board file for a real chip is one problem with the right chip', () => {
  const result = explain(['Info : esp_usb_jtag: Device found. Base speed 24000KHz, div range 1 to 255',
    'Info : JTAG tap: esp32c6.tap0 tap/device found: 0x00017c25 (mfg: 0x612 (Espressif Systems), part: 0x0017, ver: 0x0)',
    'Warn : JTAG tap: esp32c6.tap0       UNEXPECTED: 0x00017c25 (mfg: 0x612 (Espressif Systems), part: 0x0017, ver: 0x0)',
    'Error: JTAG tap: esp32c6.tap0  expected 1 of 1: 0x0000dc25 (mfg: 0x612 (Espressif Systems), part: 0x000d, ver: 0x0)',
    'Error: [esp32c6] Unsupported DTM version: -1', 'Error: [esp32c6] Could not identify target type.'], book);
  assert.deepEqual([names(result), result.others.length, result.chip], [['jtag-id'], 0, 'esp32c5']);
  assert.match(result.problems[0].steps[1].text, /^The esp32c5 answered/);
  assert.match(result.notes[0].text, /for the esp32c6, but the chip is an esp32c5/);
});

test('the FreeRTOS table may be missing until the app has started', () => {
  const [missing, found] = ['Warn : esp_symbols table size (255) is bigger than expected (16)', 'Info : Detected FreeRTOS version: (10.5.1)'];
  const look = (...lines) => explain([tap('esp32c5'), ...lines], book).problems.map((one) => [one.problem.id, one.harmless]);
  assert.deepEqual(look(missing, missing), [['symbol-table', false]]);
  assert.deepEqual(look(missing, missing, found), [['symbol-table', true]]);
  assert.deepEqual(look(missing, found, missing), [['symbol-table', true], ['symbol-table', false]], 'it fails once more');
  assert.deepEqual(look(missing, found, missing, found), [['symbol-table', true]]);
});

test('what OpenOCD prints when all is well can be ignored', () => {
  const memory = (at) => [`Error: [esp32c5] Failed to read memory (addr=${at})`, '  progbuf=failed (execute abstract failed), sysbus=disabled, abstract=disabled'];
  const result = explain(['Warn : [esp32c5] Failed to read memory via program buffer.', 'Info : [esp32c5] Chip revision v1.2',
    'Warn : Installed stub code magic_num(0x1000006F) stub_version(13) idf_key(13)', 'Warn : Expected stub code magic_num(0xFEEDFACE) stub_version(3) idf_key(5C3A9F5A)',
    ...memory('0x0'), ...memory('0x4')], book);
  assert.deepEqual(result.problems.map((one) => [one.problem.id, one.harmless]), [['memory-way', true], ['stub-image', true], ['memory-zero', true]]);
  assert.equal(result.others.length, 0);
  assert.equal(explain(memory('0x40800000'), book).others.length, 1);
});

test('each code with an explanation exists', () => {
  const all = new Set(Object.values(data.codes).flatMap((one) => Object.values(one)));
  assert.deepEqual(Object.keys(book.codes).filter((one) => !all.has(one)), []);
});

test('each entry is complete', () => {
  assert.equal(new Set(book.problems.map((one) => one.id)).size, book.problems.length);
  for (const one of book.problems) {
    if (one.expected === 'always') {
      assert.ok(one.id && one.title && one.harmless && one.lines.length, one.id);
      continue;
    }
    assert.ok(one.title && one.means && one.lines.length && one.causes.length && one.steps.every((name) => book.steps[name]), one.id);
    for (const { cause, try: advice, fixed } of one.causes) assert.ok(cause && advice && (!fixed || /^\d{8}$/.test(fixed)), one.id);
  }
});

test('the shell command reads a log from a pipe', () => {
  const said = execFileSync(process.execPath, [path.join(folder, 'explain.js')], { input: `${start('20251215')}\nError: LIBUSB_ERROR_ACCESS`, encoding: 'utf8' });
  assert.match(said, /No permission to open the USB device/);
  assert.match(said, /issues\/262/);
});
