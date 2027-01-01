// Checks what is said about a restart, a missing core dump and a watchdog. The lines are from real logs.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { causeOf } = require('../server/crash.js');
const { readWatchdog } = require('../server/watchdog.js');
Object.assign(globalThis, { DebugWords: require('../web/debug-words.js'), ToolText: require('../web/tool-text.js') });
const Crash = require('../web/crash.js');

const signs = (...text) => Crash.find(text.join('\n').split('\n').map((one) => ({ text: one })))?.signs;
const draw = (one, live) => Crash.draw({ from: 'log', signs: one }, live);
const boot = (code, name, ...more) => [`rst:0x${code} (${name}),boot:0x18 (SPI_FAST_FLASH_BOOT)`, ...more].join('\n');
const lockup = boot('1a', 'CPU_LOCKUP', 'Core0 Saved PC:0x40800102');
const abort = 'abort() was called at PC 0x4200c2f3 on core 0';
const late = (task) => `E (10309) task_wdt: Task watchdog got triggered. The following tasks/users did not reset the watchdog in time:
E (10309) task_wdt:  - ${task} (CPU 0)\nE (10309) task_wdt: Tasks currently running:\nE (10309) task_wdt: CPU 0: IDLE\nE (10309) task_wdt: Aborting.`;

test('only a reset that is no normal one is explained', () => {
  for (const [code, name] of [['1', 'POWERON'], ['13', 'GLITCH_RTC_RST'], ['c', 'SW_CPU'], ['17', 'USB_UART_CHIP_RESET'], ['18', 'JTAG_CPU']]) assert.equal(signs(boot(code, name)), undefined, name);
  assert.deepEqual(signs(boot('1', 'POWERON'), lockup, lockup, boot('c', 'SW_CPU')), { reset: { kind: 'lockup', name: 'CPU_LOCKUP', times: 2, pcs: ['0x40800102'] } });
  assert.equal(signs(lockup, abort, 'Rebooting...'), undefined, 'the crash came later');
  assert.equal(signs(boot('f', 'BROWNOUT')).reset.kind, 'power');
  const { reset } = signs(abort, 'Rebooting...', lockup);
  assert.deepEqual([reset.kind, reset.later], ['lockup', true], 'the panic handler was done before');
  assert.match(Crash.draw({ from: 'dump', tool: 'x', text: 'Crash: abort', signs: { reset } }), /printed before this reset/);
  assert.match(draw(signs('E (512) BOD: Brownout detector was triggered', boot('3', 'SW_SYS'))), /too low.*ESP-IDF printed/s);
  assert.match(draw(signs(boot('10', 'RTC_WDT_SYS'))), /hardware watchdog reset the chip.*RTC_WDT_SYS/s);
  assert.match(draw(signs(lockup), true), /data-before/);
  assert.doesNotMatch(draw(signs(lockup)), /data-before/, 'without a target nothing can be halted');
});

test('a chip without a lockup reset runs into the interrupt watchdog', () => {
  // An ESP32-C6 with an overwritten TCB. Here the ROM prints a crash, since the panic handler of ESP-IDF cannot run.
  const rom = "Guru Meditation Error: Core 0 panic'ed (Load access fault)\nCore 0 register dump:\nPC      : 0x4000179c  RA      : 0x40000000  SP      : 0x4087e610  GP      : 0x00000000\nMSTATUS : 0x00001881";
  const found = signs(rom, boot('8', 'TG1_WDT_HPSYS', 'Saved PC:0x400292e8'));
  assert.deepEqual(found, { reset: { kind: 'loop', name: 'TG1_WDT_HPSYS', times: 1, pcs: ['0x400292e8'] } });
  assert.match(draw(found, true), /Likely.*panic handler could not run.*data-before/s);
  assert.equal(Crash.find([...rom.split('\n'), boot('8', 'TG1_WDT_HPSYS')].map((text) => ({ text }))).panic, undefined, 'the registers of the ROM explain nothing');
  assert.equal(signs(abort, 'Rebooting...', boot('c', 'SW_CPU'), rom, boot('8', 'TG1_WDT_HPSYS')).reset.kind, 'loop');
});

test('a watchdog that cut the panic handler off is not one that fired in the app', () => {
  assert.equal(signs(abort, boot('10', 'RTC_WDT_SYS')).reset.kind, 'cut');
  const { reset, watchdog } = signs(late('IDLE0').replace('CPU 0: IDLE', 'CPU 0: main').replace('Aborting', 'Print CPU 0 (current core) registers'), 'Core  0 register dump:', 'I (20309) app: still here', boot('10', 'RTC_WDT_SYS'));
  assert.deepEqual([reset.kind, watchdog.late[0].task], ['watchdog', 'IDLE0'], 'by default the task watchdog only prints');
  assert.equal(signs('E (10309) task_wdt: Print CPU 0 (current core) registers', 'Core  0 register dump:', boot('10', 'RTC_WDT_SYS')).reset.kind, 'watchdog');
  assert.equal(signs(abort, 'CPU halted.', boot('10', 'RTC_WDT_SYS')).reset.kind, 'watchdog');
  for (const end of ['Rebooting...', '================= CORE DUMP END =================']) assert.equal(signs(abort, end, boot('c', 'SW_CPU')), undefined);
  assert.equal(signs(abort, 'Rebooting...', boot('c', 'SW_CPU'), boot('10', 'RTC_WDT_SYS')).reset.kind, 'watchdog');
});

test('a core dump that was not saved has its reason', () => {
  const found = "I (120) esp_core_dump_flash: Found partition 'coredump' @ 110000 262144 bytes";
  const space = ['E (3363) esp_core_dump_flash: Not enough space to save core dump!', 'E (3363) esp_core_dump_common: Core dump write failed with error=257'];
  assert.deepEqual(signs(found, abort, ...space), { unsaved: { kind: 'space', size: 262144 } });
  assert.match(draw(signs(found, abort, ...space)), /did not fit.*262,144 bytes/s);
  assert.equal(signs(found, abort, ...space, 'Rebooting...', boot('c', 'SW_CPU'), abort), undefined, 'the last crash is another one');
});

test('the task watchdog names the late tasks, and not the one that was running', () => {
  const found = signs(late('<b>sensor</b>'));
  assert.deepEqual(found.watchdog, { kind: 'task', late: [{ task: '<b>sensor</b>', own: 0 }], running: [{ task: 'IDLE', core: 0 }] });
  assert.match(draw(found), />Likely<.*&#60;b&#62;sensor.*waited too long/s);
  assert.deepEqual(signs(late('worker').replace('CPU 0)', 'CPU 1)').replace('CPU 0: IDLE', 'CPU 0: worker\nE (10309) task_wdt: CPU 1: IDLE1'), ' - status: ok').watchdog.late, [{ task: 'worker', own: 1 }], 'the app prints lists too');
  assert.match(draw(signs(late('worker').replace('CPU 0)', 'CPU 1)').replace('CPU 0: IDLE', 'CPU 0: worker\nE (10309) task_wdt: CPU 1: IDLE1'))), /waited too long/, 'the task of that name on the other core is another one');
  assert.equal(signs(late('sensor'), boot('1', 'POWERON')), undefined, 'the app started again');
  assert.equal(signs(late('sensor'), "Guru Meditation Error: Core  0 panic'ed (Store access fault)."), undefined, 'a later crash is another one');
});

const report = (text, tasks) => ({ text: `Crash: ${text}`, tasks: tasks.map((task) => ({ task, frames: [{ file: 'main/a.c', name: `work${task}`, line: task }] })), functions: [] });
const task = (number, state, priority, more) => ({ task: number, name: `t${number}`, state, priority, core: 0, ...more });
const explain = (text, tasks, watchdog) => {
  const all = report(text, tasks.map((one) => one.task));
  return Crash.draw({ from: 'file', tool: 'x', text: all.text, watchdog: readWatchdog({ tasks, watchdog }, all) });
};

test('the state of the tasks says why the task watchdog fired', () => {
  const twdt = (tasks, running, ...names) => explain('Task watchdog got triggered', tasks, { running: [running], late: names.map((one) => ({ task: one })) });
  assert.match(twdt([task(1, 'ready', 5), task(2, 'ready', 2), task(3, 'ready', 1)], 1, 2), />Likely<.*t1 kept the CPU, so t2 could not run.*work2.*work1.*Also ready and not running: t3/s);
  assert.match(twdt([task(1, 'ready', 5)], 1, 1), /t1 ran too long/);
  assert.match(twdt([task(1, 'ready', 0), task(2, 'blocked', 5)], 1, 2), />Confirmed<.*t2 waited too long.*without a timeout.*not to blame/s);
  assert.match(twdt([task(1, 'ready', 0), task(2, 'suspended', 5)], 1, 2), />Confirmed<.*t2 was suspended/s);
  assert.match(twdt([task(1, 'ready', 0), task(2, 'delayed', 5, { ticks: 2 ** 32 - 398 })], 1, 2), /398 ticks ago.*did not wake it in time/s);
  assert.equal(readWatchdog({ tasks: [], watchdog: { late: [{ task: 1 }], running: [1] } }, report('abort', [1])), null, 'another crash');
  const { late: [user] } = readWatchdog({ tasks: [], watchdog: { late: [{ user: 'loop' }], running: [1] } }, report('Task watchdog got triggered', []));
  assert.deepEqual(user, { user: 'loop' });
});

test('the interrupt watchdog says what kept the interrupts off', () => {
  const iwdt = (critical, interrupt) => explain('Interrupt wdt timeout on CPU1 (interrupt watchdog)', [task(1, 'ready', 5)], { running: [7, 1], critical: [0, critical], interrupt: [0, interrupt] });
  assert.match(iwdt(1, 0), />Confirmed<.*t1 was in a critical section.*Core 1.*work1/s);
  assert.match(iwdt(1, 1), /interrupt handler did not return/);
  assert.match(iwdt(0, 0), />Likely<.*interrupts were off\./s);
});

test('a crash that ESP-IDF did not save has the name of its exception', () => {
  assert.equal(causeOf({ cause: 0x30000005, value: 0x72657465 }), 'Load access fault at 0x72657465');
  assert.equal(causeOf({ cause: 2, value: 0 }), 'Illegal instruction');
  assert.equal(causeOf({ cause: 0x80000018, value: 0 }), 'Interrupt 24');
});
