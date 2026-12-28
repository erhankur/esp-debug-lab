// Finds a crash in what the app printed, and shows what the tools of ESP-IDF say about it.
'use strict';
const Crash = {};
{
  const plain = (text) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '').trim();
  const sign = /^(Guru Meditation Error|abort\(\) was called|assert failed|Core +\d register dump:|=+ CORE DUMP START =+)/;

  // The last crash in these lines, or null. Its core dump is the best to have. Without one there
  // may be the registers with the stack. A debugger that halts the chip lets neither come.
  Crash.find = (lines) => {
    const all = lines.map(({ text }) => plain(text));
    const last = all.findLastIndex((one) => sign.test(one));
    if (last < 0) return null;
    const end = all.findLastIndex((one) => /^=+ CORE DUMP END =+$/.test(one));
    const start = all.slice(0, Math.max(0, end)).findLastIndex((one) => /^=+ CORE DUMP START =+$/.test(one));
    const registers = all.findLastIndex((one) => /^Core +\d register dump:/.test(one));
    if (start >= 0 && last <= start) return { dump: all.slice(start + 1, end).filter((one) => /^[A-Za-z0-9+/]+=*$/.test(one)).join('\n') };
    if (registers < 0 || all.slice(registers + 1).some((one) => /^(Guru Meditation Error|abort\(\) was called|assert failed)/.test(one))) return {};
    const rest = all.slice(registers);
    const stack = rest.findLastIndex((one) => /^[0-9a-f]{8}: (0x[0-9a-f]{8} ?)+$/.test(one));
    const printed = rest.map((one) => /^ELF file SHA256: +([0-9a-f]+)/.exec(one)?.[1]).find(Boolean);
    return stack < 0 ? {} : { panic: `${rest.slice(0, stack + 1).join('\n')}\n`, ...(printed && { printed }) };
  };

  const sources = {
    chip: ['the registers and the RAM of the halted chip', 'A hardware trace would say more. Start one before the crash, or let the app do it.'],
    dump: ['the core dump in the UART console', ''],
    panic: ['the registers and the stack in the UART console', 'A core dump would say more. ESP-IDF prints one if its setting for core dumps is UART.'],
  };

  const hex = (value) => `0x${value.toString(16).padStart(8, '0')}`;

  // The lines around a call, with its own line marked.
  Crash.source = (source) => (source ? `<pre>${source.lines.map((line, index) => {
    const number = source.from + index;
    const row = `${String(number).padStart(5)}  ${DebugWords.escape(line)}`;
    return number === source.line ? `<mark>${row}</mark>` : row;
  }).join('\n')}</pre>` : '');

  // What the heap says about the crash. Its damage is often older than the crash and from other code. Who
  // did it is only known after the search, so before that the text names the place and what is usual.
  const damaged = ({ kind, at, text, block }, by, live, alone) => {
    const { escape } = DebugWords;
    const name = !block ? '' : block.name ? `<code>${escape(block.name)}</code>` : block.owner ? `a block of ${escape(block.owner)}` : 'a block without a known owner';
    const size = !block ? '' : block.size === null ? `the address ${hex(block.address)}` : `${block.size.toLocaleString('en')} bytes at ${hex(block.address)}`;
    const wrote = text ? ` The text <code>${escape(text)}</code> goes over it.` : '';
    const twice = kind === 'twice';
    const what = {
      guard: `The guard behind ${name}, which has ${size}, was overwritten at ${hex(at)}.${wrote} Usually something wrote past the end of this block.`,
      size: `The header behind ${name}, which has ${size}, was overwritten at ${hex(at)}.${wrote} Often this block was written past its end, but a wrong index or pointer of other code does the same.`,
      head: `The guard in front of ${name}, which has ${size}, was overwritten at ${hex(at)}. Something wrote before the start of this block, or far past the end of another one.`,
      link: `The free block with ${size} was changed at ${hex(at)} after it was freed. Usually something still uses an old pointer.`,
      list: `The list of free blocks at ${hex(at)} leads to a place where no free block is. Usually a link in a freed block was overwritten, and <code>malloc</code> took it over later. The search follows it back to that block.`,
      twice: `The block with ${size} was freed again although it was free. The crash shows the second free, not the first.`,
    }[kind];
    const first = (calls) => escape(calls.find((one) => / at (?!components\/(heap|esp_libc)\/)/.test(one)) ?? calls[0] ?? 'code without a name');
    const earlier = by?.earlier?.map((one) => `<li>${first(one.calls)}, ${Crash.where(one)}</li>`).join('');
    return `<details class="reason" open><summary>${twice ? 'A block was freed twice.' : `The heap is damaged${alone ? '. The app has not crashed yet.' : ', so the crash may come from other code than the one that crashed.'}`}</summary><p>${what}</p>`
      + (by ? `<h4>${twice ? 'Freed before by' : 'Written by'} ${first(by.calls)}</h4><p>This was ${Crash.where(by)}.${twice ? '' : ' The chip was halted at this write.'}</p>${Crash.source(by.source)}<p>Its calls, the innermost first</p><pre>${by.calls.map(escape).join('\n')}</pre>` : '')
      + (earlier ? `<p>The same address was also freed before that, the newest first. Other code can get a freed block in between, so look for the one that keeps an old pointer.</p><ol>${earlier}</ol>` : '')
      + (live ? `<p>${by ? '' : `<button data-writer="start">${twice ? 'Find who freed it before' : 'Find the code that wrote it'}</button> `}${block ? `<button data-heap="${block.address}">Show the block in the heap</button>` : ''}</p>`
        + (by ? '' : '<small>This resets the chip and runs the app again. It works if the app uses the same address again.</small>') : '')
      + '</details>';
  };

  // `live` says that the chip is here, so that the reader can go on with it.
  // In which task or interrupt some code ran.
  Crash.where = ({ task, core, interrupt }) => `${interrupt ? 'in an interrupt' : task ? `in the task ${DebugWords.escape(task)}` : 'in code of no known task'}${core === null || core === undefined ? '' : ` on core ${core}`}`;

  Crash.draw = (report, live = false, traces = true) => {
    if (!report) return '';
    const { escape } = DebugWords;
    const { from, tool, text, info, core, trace, left, damage, by } = report;
    if (from === 'heap') return damaged(damage, by, live, true);
    const [what, more] = sources[from];
    const hint = trace === 'used' || trace === 'unused' ? '' : trace === 'open' ? 'The app was recording a hardware trace, but nobody knows where it ends. ESP-IDF finishes it for a debugger if the app is built with CONFIG_ESP_RISCV_TRACE_OPENOCD and CONFIG_ESP_DEBUG_OCDAWARE.' : from === 'chip' && !traces ? '' : more;
    const missing = left === null ? 'Tasks can be missing, because the lists of FreeRTOS could not be read.' : left ? `${left} ${left === 1 ? 'task is' : 'tasks are'} missing, because the crash broke the lists of FreeRTOS or the stack is not in the internal RAM.` : '';
    const title = /^Crash: (.+)$/m.exec(text)?.[1] ?? text.split('\n')[0];
    return `${damage ? damaged(damage, by, live) : ''}<details class="reason" open><summary>The app crashed. ${escape(title)}</summary><small>From ${what}${trace === 'used' ? ' and the hardware trace' : ''}, by ${escape(tool)}.</small>${core ? ' <button data-core>Save core dump</button>' : ''}<pre>${ToolText.paint(text)}</pre>${info ? `<details><summary>Core dump, with registers and tasks</summary><pre>${ToolText.paint(info)}</pre></details>` : ''}${[missing, hint].filter(Boolean).map((one) => `<small>${one}</small>`).join('')}</details>`;
  };
  Crash.sources = Object.keys(sources);
}
if (typeof module !== 'undefined') module.exports = Crash;
