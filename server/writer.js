// Finds the code that writes to a place in the RAM, with a hardware watchpoint. A crash shows only
// what was damaged and nobody recorded who did it, so then the app runs again from its start.
'use strict';
const { setTimeout: delay } = require('node:timers/promises');
const EspMap = require('../web/esp-map.js');

const turn = 1500; // One call takes about this long, so that the reader can stop between two.
const hex = (value) => `0x${value.toString(16).padStart(8, '0')}`;

async function tell(esp, script) {
  const answer = await esp.within(esp.send(`if {[catch {${script}} said]} { error $said }; set said`));
  if (!answer.startsWith('0')) throw new Error(`OpenOCD could not watch the memory. ${answer.slice(2).trim()}`.trim());
  // A step also says where the core halted, before the answer.
  return answer.trim().split('\n').at(-1).replace(/^0 /, '').trim();
}

const quietly = (esp, work) => esp.ask(async () => {
  esp.sampling = true;
  try {
    return await work();
  } finally {
    esp.sampling = false;
    esp.collect();
    if (!esp.problem) await esp.lookForPoints();
  }
});

// Halts the chip for some work. If that fails, or if it runs `on`, the chip goes on as before.
async function halted(esp, on, work) {
  const { running } = await esp.look();
  let done = false;
  try {
    const answer = await work();
    done = true;
    return answer;
  } finally {
    if (running && (on || !done)) {
      await tell(esp, 'resume').catch(() => {});
      esp.ran = true;
    }
  }
}

// Some words of the chip.
const words = (esp, at, count) => quietly(esp, () => halted(esp, true, async () => (await tell(esp, `halt; read_memory ${hex(at)} 32 ${count}`)).split(/\s+/).map(Number)));

// Watches the place and lets the app run, from its start or from where it is. With an entry the watch
// begins there, since the code before it is the bootloader, which has other things at the same addresses.
const watch = (esp, at, { size = 4, reset = true, entry = null } = {}) => quietly(esp, async () => {
  if (esp.trace) throw new Error('Stop the hardware trace first.');
  // Its hits could not be told from those of the search.
  if ((await esp.lookForPoints()).watched) throw new Error('Remove the watchpoint that is set, such as with rwp, then start again.');
  // The breakpoints of the reader would stop the app during the search, so they come back at its end.
  const parked = reset && esp.points.list.length ? esp.anew() : { off: 'set lab_bad 0', on: '', mine: [], soft: 0 };
  const good = await halted(esp, false, async () => {
    await tell(esp, reset ? `reset halt; ${parked.off}` : 'halt');
    if (reset && await tell(esp, 'set lab_bad') !== '0') return false;
    try {
      if (entry !== null) await tell(esp, `bp ${hex(entry)} 2 hw; set bad [catch {resume; wait_halt 5000} said]; rbp ${hex(entry)}; if {$bad} {error $said}`);
      await tell(esp, `wp ${hex(at)} ${size} w; if {[catch {resume} said]} {rwp ${hex(at)}; error $said}`);
    } catch (error) {
      if (parked.on) await tell(esp, `catch {halt}; ${parked.on}`).catch(() => {});
      for (const one of parked.mine) esp.yours.add(one);
      throw error;
    }
    return true;
  });
  if (!good) throw new Error('OpenOCD could not put the code in the RAM back, so the target stays halted. Press Reset and run, then start again.');
  esp.hunt = { ...parked, lost: false };
  esp.ran = true;
  await esp.look();
});

// Goes on until a write that `wanted` takes, or for one turn. `hit` has the registers and the core of
// the writer and the word before and after, and the chip stands behind that write. `stopped` says that
// the chip halted for another reason, such as the crash.
const follow = (esp, at, wanted, size = 4) => quietly(esp, async () => {
  const end = Date.now() + turn;
  const read = `read_memory ${hex(at)} ${size * 8} 1`;
  let writes = 0;
  while (Date.now() < end) {
    if (esp.hunt?.lost) throw new Error('The target was reset, so the search has ended. Start it again.');
    const { running, core, pc } = await esp.look();
    if (running) {
      // OpenOCD looks at the chip ten times a second only.
      await tell(esp, 'foreach one [target names] { $one arp_poll }');
      await delay(2);
      continue;
    }
    const reason = await tell(esp, '[target current] debug_reason');
    if (reason === 'watchpoint') {
      writes++;
      const registers = (await esp.around()).live[core ?? 0];
      // The core halts before it writes.
      const was = Number(await tell(esp, read));
      const hit = { registers, core, pc, was, now: Number(await tell(esp, `step; ${read}`)) };
      if (await wanted(hit, async (place) => {
        const text = EspMap.at(esp.target, place) === 'RAM' ? await tell(esp, `read_memory ${hex(place)} 32 1`) : '';
        return text ? Number(text) : null;
      })) return { writes, hit };
      // After a write that the caller took and did not want, the chip still stands behind the step.
    } else if (reason !== 'single-step') return { writes, stopped: true };
    await tell(esp, 'resume');
    esp.ran = true;
  }
  return { writes };
});

// Ends the watch. The chip stays as it is, or with `go` runs on from a write that halted it.
const leave = (esp, at, go = false) => quietly(esp, async () => {
  const { running } = await esp.look();
  const runs = running || (go && /^(watchpoint|single-step)$/.test(await tell(esp, '[target current] debug_reason')));
  const { on = '', mine = [], soft = 0, lost } = esp.hunt ?? {};
  esp.hunt = null;
  await tell(esp, `${running ? 'halt; ' : ''}rwp ${hex(at)}; ${on}${runs ? '; resume' : ''}`);
  for (const one of mine) esp.yours.add(one);
  const said = lost ? await esp.recover() : on || soft ? await esp.done({ mine, soft }) : [];
  for (const text of said) esp.note(text);
  if (runs) esp.ran = true;
  await esp.look();
});

module.exports = { follow, leave, watch, words };
