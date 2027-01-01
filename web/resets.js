// Says why a chip restarted, why there is no core dump and why a watchdog fired. It finds this in what the
// ROM, ESP-IDF and the app printed. For a watchdog a core dump or a halted target says more.
'use strict';
const Resets = {};
{
  const booted = /^rst:0x([0-9a-f]+) \((\w+)\)/i;
  // The numbers mean the same in all RISC-V chips, and the names do not. GLITCH_RTC_RST is the clock of the C2 and C3.
  const kindOf = (code, name) => (code === 0x1a ? 'lockup' : code === 0x0f || (/GLITCH/.test(name) && name !== 'GLITCH_RTC_RST') ? 'power' : [0x08, 0x11].includes(code) ? 'loop' : [0x07, 0x09, 0x0b, 0x0d, 0x10, 0x12].includes(code) ? 'watchdog' : null); // ESP-IDF uses the watchdog of a loop for the interrupts.
  const ended = /^Rebooting\.\.\.|^=+ CORE DUMP END =+$|Core dump has been saved/;
  // After a watchdog that only prints, the app goes on.
  const wentOn = /^CPU halted|^[EWIDV] \(\d+\) (?!esp_core_dump|task_wdt)/;
  const brownout = 'Brownout detector was triggered'; // ESP-IDF prints it and then resets the chip itself.
  const problems = [
    ['space', /Not enough space to save core dump|Too small core dump partition/], ['none', /No core dump partition found|Invalid flash partition config/],
    ['kept', /Core dump already exists in flash/], ['failed', /Core dump write failed|Core dump flash config is corrupted/]];

  // `all` are the printed lines, and `crash` is where the last crash begins in them, or -1. Only what
  // belongs to the last crash or the last reset counts. The answer is null if there is nothing to say.
  Resets.find = (all, crash) => {
    const boots = all.flatMap((text, at) => {
      const [, code, name] = booted.exec(text) ?? [];
      return name ? [{ at, code: parseInt(code, 16), name }] : [];
    });
    const last = boots.findLastIndex((one) => kindOf(one.code, one.name));
    const bad = last < 0 || boots[last].at < crash ? null : boots[last];
    const next = boots.find((one) => one.at > crash);
    const signs = {};
    const after = bad && crash >= 0 && next === bad ? all.slice(crash, bad.at) : [];
    const same = after.length > 0 && !after.some((one) => wentOn.test(one)); // The reset belongs to the crash.
    const kind = bad && kindOf(bad.code, bad.name);
    const guarded = /watchdog|loop/.test(kind) && same;
    const done = after.some((one) => ended.test(one));
    if (bad && !(guarded && done)) {
      let times = 1;
      while (boots[last - times]?.code === bad.code) times += 1;
      const pcs = all.slice(bad.at + 1, bad.at + 4).flatMap((one) => /^(?:Core\d )?Saved PC: *(0x[0-9a-f]+)/i.exec(one)?.[1] ?? []);
      // The panic handler starts this watchdog itself, so that it cannot hang.
      // The task watchdog can print registers without a panic.
      const cut = guarded && !all.slice(Math.max(0, crash - 3), crash + 1).some((one) => /\bPrint CPU \d/.test(one));
      signs.reset = { kind: cut ? 'cut' : kind, name: bad.name, times: cut ? 1 : times, pcs, ...(crash >= 0 && (!same || done) && { later: true }) };
    }
    const low = all.findLastIndex((one) => one.includes(brownout));
    if (low > crash && low > (bad?.at ?? -1)) signs.reset = { kind: 'power', name: brownout, times: 1, pcs: [] };
    // The last crash, or without one what was printed since the last start.
    const boot = boots.findLast((one) => crash < 0 || one.at < crash)?.at ?? 0;
    const own = all.slice(boot, crash < 0 ? undefined : next?.at);
    const [lost] = (crash >= 0 && problems.find(([, text]) => own.some((one) => text.test(one)))) || [];
    const size = own.map((one) => /Found partition '[^']*' @ \w+ (\d+) bytes/.exec(one)?.[1]).find(Boolean);
    if (lost) signs.unsaved = { kind: lost, ...(size && { size: Number(size) }) };
    const late = own.findLastIndex((one) => /Task watchdog got triggered/.test(one));
    // By default this watchdog only prints, and another crash can come after it.
    const other = crash >= 0 && own.slice(late + 1, crash - boot + 1).some((one) => /^(Guru Meditation Error|abort\(\) was called|assert failed)/.test(one));
    if (late >= 0 && !other) {
      const said = own.slice(late + 1, late + 100).map((one) => one.replace(/^E \(.*?\) task_wdt: ?/, ''));
      const from = said.findIndex((one) => /^Tasks currently running/.test(one));
      const names = said.slice(0, Math.max(0, from)).flatMap((one) => { const [, task, cores] = /^ ?- (.+?)(?: \(CPU ([\d/]+)\))?$/.exec(one) ?? []; return task ? [{ task, own: /^\d$/.test(cores) ? Number(cores) : null }] : []; });
      const running = said.slice(from + 1, from + 3).flatMap((one) => { const [, core, task] = /^CPU (\d): (.+)$/.exec(one) ?? []; return task ? [{ task, core: Number(core) }] : []; });
      if (names.length && running.length) signs.watchdog = { kind: 'task', late: names, running };
    }
    return Object.keys(signs).length ? signs : null;
  };

  const box = (level, title, why, text) => `<details class="reason" open><summary>${DebugWords.sure(level)}${title}</summary><small>${why}</small>${text}</details>`;
  const whole = (value) => value.toLocaleString('en');
  const joined = (all) => (all.length < 2 ? all.join('') : `${all.slice(0, -1).join(', ')} and ${all.at(-1)}`);

  // A target can be halted while its registers and its RAM still show the cause.
  const before = (name, live) => (live === true ? `<p><button data-before>${name}</button></p><small>This resets the target, sets a hardware breakpoint at the panic handler and runs the app again.</small>`
    : '<small>A connected target can be halted before that, while its registers and its RAM still show the cause.</small>');

  // `live` says whether a target is connected.
  Resets.reset = ({ kind, name, times, pcs }, live) => {
    const { escape } = DebugWords;
    const said = name === brownout ? `ESP-IDF printed <code>${escape(name)}</code>.` : `The ROM printed the reset reason <code>${escape(name)}</code>${times > 1 ? ` ${times} times` : ''}.`;
    if (kind === 'lockup') return box('confirmed', 'The CPU locked up, so there is no panic output and no core dump.', said,
      `<p>An exception came while the CPU was handling another one. Usually the stack pointer was wrong, such as after a TCB was overwritten.</p>${before('Halt before the lockup', live)}`);
    if (kind === 'power') return box('confirmed', 'The supply voltage was too low or unstable.', said, '<p>Check the power supply, the cable and the peaks of the current, such as those of Wi-Fi.</p>');
    if (kind === 'cut') return box('confirmed', 'A watchdog reset the chip before the panic handler was done.', said, '<p>ESP-IDF gives the panic handler 10 seconds. A long core dump needs more on a slow UART. Save it to flash, or raise the baud rate of the console.</p>');
    if (kind === 'loop') return box('likely', 'The panic handler could not run, so the interrupt watchdog reset the chip.', said,
      `<p>Usually an exception came again and again, because the stack pointer was wrong, such as after a TCB was overwritten. What the ROM prints about a crash is only an effect of that.</p>${before('Halt at the exception', live)}`);
    return box('confirmed', 'A hardware watchdog reset the chip without panic output.', said,
      `<p>The panic handler did not run, or the app uses this watchdog without an interrupt. esptool can also reset the chip this way after flashing.${pcs.length ? ` The last PC was ${joined(pcs.map((one) => `<code>${escape(one)}</code>`))}.` : ''}</p>`);
  };

  Resets.unsaved = ({ kind, size }) => {
    const [title, text] = {
      space: ['The core dump did not fit into its partition.', `${size ? `The partition has ${whole(size)} bytes. ` : ''}Make it larger in the partition table. With CONFIG_ESP_COREDUMP_CAPTURE_DRAM it also has to hold the RAM.`],
      none: ['The app has no partition for core dumps.', 'Add one of the subtype <code>coredump</code> to the partition table.'],
      kept: ['An older core dump is still in the flash, so this one was not saved.', 'The app has CONFIG_ESP_COREDUMP_FLASH_NO_OVERWRITE. Erase the older one with <code>esp_core_dump_image_erase()</code>.'],
      failed: ['The core dump could not be saved.', 'The lines after the panic output say where it failed.'],
    }[kind];
    return box('confirmed', title, 'ESP-IDF printed it after the crash.', `<p>${text}</p>`);
  };

  const place = ({ name, file, line }) => (name ? ` in <code>${DebugWords.escape(name)}()</code>${file ? ` <small>${DebugWords.escape(file.split('/').at(-1))}:${line}</small>` : ''}` : '');
  const interrupts = {
    critical: ['confirmed', (task) => `The interrupts were off, because ${task} was in a critical section.`, 'FreeRTOS counts how deep the CPU is in critical sections, and it was in one.', 'Leave the critical section before waiting for anything.'],
    interrupt: ['confirmed', () => 'An interrupt handler did not return in time.', 'FreeRTOS counts how deep the CPU is in interrupts, and it was in one.', 'An interrupt handler must not wait or take a mutex.'],
    off: ['likely', () => 'The interrupts were off.', 'The CPU was in no critical section and in no interrupt handler of FreeRTOS.', 'Look for code that turns the interrupts off itself.'],
  };

  // Why a watchdog fired. Without a core dump only the names of the tasks are known. FreeRTOS runs the idle
  // task only if no other one is ready, so then the late task was waiting.
  Resets.watchdog = ({ kind, inside, late = [], running, ready = [] }) => {
    const { escape } = DebugWords;
    const task = (one) => (one.look ? `<button data-look="${one.look.join()}">${escape(one.task ?? 'unknown task')}</button>` : `<span class="who">${escape(one.user ?? one.task ?? 'unknown task')}</span>`);
    const names = (all) => joined(all.map((one) => escape(one.user ?? one.task ?? 'unknown task')));
    const now = running.map((one) => `<li>Core ${one.core} was running ${task(one)}${one.priority === undefined ? '' : `, priority ${one.priority}`}${place(one)}</li>`).join('');
    if (kind === 'interrupt') {
      const [level, title, why, advice] = interrupts[inside];
      return box(level, title(names(running)), why, `<ol>${now}</ol><small>${advice}</small>`);
    }
    const overdue = (one) => one.ticks > 2 ** 31; // The number of ticks starts again from 0.
    const idle = (one) => /^IDLE\d?$/.test(one.task ?? '');
    const free = (one) => one.own === null || one.own === undefined;
    const same = (one, other) => other.task === one.task && (free(one) || other.core === one.own);
    const over = (one) => running.filter((other) => !idle(other) && !same(one, other) && (free(one) || other.core === one.own) && !(other.priority < one.priority));
    const stateOf = (one) => one.state ?? (one.user !== undefined ? null : running.some((other) => same(one, other)) ? 'running' : over(one).length ? 'ready' : 'blocked');
    const of = (state) => late.filter((one) => stateOf(one) === state);
    const guess = late.every((one) => one.state === undefined);
    const why = guess ? 'From the tasks that ESP-IDF printed.' : 'From the state of the tasks when the watchdog fired.';
    const says = {
      ready: guess ? 'was not running' : 'was ready and did not run', running: 'was running', blocked: guess ? 'was not running' : 'was waiting without a timeout', suspended: 'was suspended',
      delayed: (one) => (overdue(one) ? `should have woken ${whole(2 ** 32 - one.ticks)} ticks ago` : `was waiting for ${whole(one.ticks)} more ticks`) };
    const rows = late.map((one) => {
      const state = says[stateOf(one)] ?? 'did not reset the watchdog';
      return `<li>${task(one)}${one.priority === undefined ? '' : `, priority ${one.priority}`}, ${typeof state === 'string' ? state : state(one)}${one.name ? ',' : ''}${place(one)}</li>`;
    }).join('');
    const hogs = running.filter((one) => of('ready').some((other) => over(other).includes(one)));
    const [level, title, advice] = hogs.length ? ['likely', `${names(hogs)} kept the CPU, so ${names(of('ready'))} could not run.`, 'A task that polls has to block between two looks, such as with <code>vTaskDelay()</code>.']
      : of('running').length ? ['likely', `${names(of('running'))} ran too long without a reset of the watchdog.`, 'Call <code>esp_task_wdt_reset()</code> in the loop, or block in it.']
        : of('suspended').length === late.length ? ['confirmed', `${names(late)} was suspended and did not reset the watchdog.`, 'Take a task off the watchdog with <code>esp_task_wdt_delete()</code> before <code>vTaskSuspend()</code>.']
        : of('blocked').length + of('delayed').length === late.length ? [guess ? 'likely' : 'confirmed', `${names(late)} waited too long and did not reset the watchdog.`,
          late.some(overdue) ? 'FreeRTOS did not wake it in time. Usually its lists or a TCB are damaged then.' : 'Look at what the task waits for. The task that was running is not to blame.']
          : ['confirmed', `${names(late)} did not reset the watchdog in time.`, ''];
    return box(level, title, why, `<ol>${rows}${now}</ol>${ready.length ? `<p>Also ready and not running: ${joined(ready.map(escape))}.</p>` : ''}${advice ? `<small>${advice}</small>` : ''}`);
  };
}
if (typeof module !== 'undefined') module.exports = Resets;
