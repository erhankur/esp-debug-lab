// Finds the functions that make the data cache of a running app miss. Short traces with the cache
// counters read in the middle give a list of suspects, and hardware breakpoints then count what one
// call of a suspect costs. A halted chip counts nothing, so the halts do not spoil the numbers.
'use strict';
const { setTimeout: delay } = require('node:timers/promises');
const CacheCounters = require('../web/cache-counters.js');
const { CacheMonitor } = require('./cache.js');

const window = 2; // Milliseconds in which one sample counts.
const calls = 10;
const enough = 5000; // A slow function is not called ten times.
const quiet = 1500; // How long a function may not be called.
const slow = 3000; // How long one call may take.
const least = 0.03; // A lower score is chance.

const counters = ({ reads }) => reads.map(([address, count]) => `[read_memory 0x${address.toString(16)} 32 ${count}]`).join(' ');
// Whether the chip stands still for another reason than a halt of this script, such as a crash.
const foreign = '[[target current] debug_reason] ne "debug-request"';
const pc = '[lindex [reg pc] 2]';
// What OpenOCD prints about a halt comes before the result.
const result = (text) => text.trim().split('\n').at(-1).trim();

// What the instruction cache and the data cache counted between two readings, or null.
function between(target, text) {
  const values = text.trim().split(/\s+/).map(Number);
  const size = CacheCounters.size(CacheCounters.of(target));
  if (values.length !== 2 * size || !values.every(Number.isInteger)) throw new Error('OpenOCD gave no values for the cache counters.');
  const all = CacheCounters.between(target, [0, 1], { at: 0, values: values.slice(0, size) }, { at: 1, values: values.slice(size) });
  if (!all || all.rows.some((row) => Object.values(row).includes(null))) return null;
  const [code, data] = all.rows;
  return { code, data };
}

// Switches the counters on for some work inside a turn, and off again whatever happens.
async function counting(esp, work) {
  const { list, watched } = esp.points;
  if (list.length + watched > 0) throw new Error('Remove your breakpoints and watchpoints first. This search needs the hardware triggers for itself, and would run past them.');
  const monitor = new CacheMonitor(esp);
  let result;
  let trouble = null;
  try {
    await monitor.open();
    if (monitor.units.length < monitor.map.units.length) throw new Error('The app uses a part of the cache counters, so nothing can be searched.');
    result = await work(monitor);
  } catch (error) {
    trouble = error;
  }
  const off = esp.problem ? !monitor.own : await monitor.release().catch((error) => {
    trouble = error;
    return false;
  });
  if (!off) trouble = new Error(`${trouble ? `${trouble.message} ` : ''}${CacheMonitor.unsure}`);
  if (trouble) throw trouble;
  return result;
}

// One short trace with the counters read around its last two milliseconds. The trace holds less than
// that, so it has to end in the same script, or it would show what ran later. `counted` is null if the
// chip stopped by itself in between, and is left as it stands then.
async function takeSuspects(esp, sure) {
  let counted = null;
  const taken = await esp.sample(sure, () => counting(esp, async (monitor) => {
    await delay(5 + Math.random() * 60);
    const read = counters(monitor.map);
    const text = result(await monitor.tell(`set out stopped; halt; if {!(${foreign})} { set ours 1; set bad [catch { set first "${read}"; set ours 0; resume; after ${window}; halt; `
      + `if {!(${foreign})} { set ours 1; set out "$first ${read}"; resume; if {[catch {esp riscv_trace stop}]} { set out unread } } } text]; `
      + 'if {$bad} { if {$ours} { catch {resume} }; error $text } }; set out'));
    if (/^(stopped|unread)$/.test(text)) return esp.record('esp riscv_trace stop');
    counted = between(esp.target, text);
    return { failed: false };
  }));
  return { ...taken, counted };
}

// One call of the function at this address. The answer has the counters before and after it, or one
// word for why there are none. Another task or a deeper call can come to the same return address, so
// the stack pointer has to be the same too. The chip goes on only if `ours` says that this script has
// halted it, and only without a breakpoint left. `point` is empty while none is set.
const hit = `[[target current] debug_reason] eq "breakpoint" && ${pc} == $point`;
const script = (at, read) => `set out stopped; set point {}; halt; if {!(${foreign})} { set ours 1; set bad [catch { `
  + `bp ${at} 2 hw; set point ${at}; set ours 0; resume; `
  + `if {[catch {wait_halt ${quiet}}]} { halt; if {!(${foreign}) || (${hit})} { set ours 1; set out quiet } } `
  + `elseif {${hit}} { set ours 1; set stack [lindex [reg sp] 2]; set back [lindex [reg ra] 2]; rbp $point; set point {}; bp $back 2 hw; set point $back; `
  + `set first "${read}"; set end [expr {[ms] + ${slow}}]; `
  + `while 1 { set ours 0; resume; if {[ms] > $end || [catch {wait_halt ${slow}}]} { halt; if {!(${foreign}) || (${hit})} { set ours 1; set out slow }; break }; `
  + `if {!(${hit})} { break }; set ours 1; if {[lindex [reg sp] 2] == $stack} { set out "$first ${read}"; break } } } `
  + '} text]; if {$point ne {} && [catch {rbp $point} said]} { set ours 0; if {!$bad} { set bad 1; set text $said } }; '
  + 'if {$ours && [catch {resume} said] && !$bad} { set bad 1; set text $said }; if {$bad} { error $text } }; set out';

// These are entered by an interrupt or a fault and not by a call, so they return to no caller.
const entered = /^_(vector_table|mtvt_table|(call_)?panic_handler|(tee_)?interrupt_handler)$/;

const middle = (values) => {
  const sorted = values.toSorted((one, other) => one - other);
  return Math.round((sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2);
};

// What one call of the function costs, with everything that it calls and that interrupts it.
function countCalls(esp, address) {
  return esp.ask(async () => {
    if (esp.trace) throw new Error('Stop the hardware trace first.');
    if (!(await esp.look()).running) throw new Error('The target is halted. Press Resume first, since this needs a running app.');
    esp.sampling = 'calls';
    const all = [];
    let why = null;
    try {
      await counting(esp, async (monitor) => {
        const end = Date.now() + enough;
        while (all.length < calls && !why && (all.length === 0 || Date.now() < end)) {
          const answer = await esp.within(esp.send(script(`0x${address.toString(16)}`, counters(monitor.map))), 3 * slow);
          if (!answer.startsWith('0')) {
            const { list } = await esp.lookForPoints();
            const { running } = await esp.look();
            throw new Error([`OpenOCD could not count this function. ${result(answer.slice(2))}`.replace(/[^.]$/, '$&.'), !running && 'The target was left halted.', list.length && 'A breakpoint is still set.'].filter(Boolean).join(' '));
          }
          const text = result(answer.slice(2));
          const one = /^(quiet|slow|stopped)$/.test(text) ? null : between(esp.target, text);
          if (one) all.push(one);
          else why = /^\w+$/.test(text) ? text : 'cleared';
        }
      });
    } catch (error) {
      throw esp.problem ? new Error(`${error.message} The target may be halted, and a breakpoint may still be set. Reset it before you use it.`) : error;
    } finally {
      esp.sampling = false;
      esp.collect();
      // Nothing may stay behind, and if it does the reader has to see it.
      if (!esp.problem) await esp.lookForPoints();
    }
    const state = await esp.look();
    const of = (pick) => { const values = all.map(pick); return { middle: middle(values), least: Math.min(...values), most: Math.max(...values) }; };
    return {
      state, points: esp.points, why, calls: all.length,
      ...(all.length && { fills: of(({ data }) => data.fills), reads: of(({ data }) => data.accesses), code: of((one) => one.code.fills) }),
    };
  });
}

// The functions that ran while the data cache missed, the most suspicious first. Each sample has the
// `fills` of the data cache, the `accesses` of the instruction cache, and in `functions` how many
// instructions ran in each function and below it, out of `total`. The score is how well its share goes
// with the fills, times the part of the fills that it can explain. One instruction fills one line at
// most, so a tiny function that only happened to be there explains next to none.
function rank(samples) {
  const fills = samples.map((one) => one.fills);
  const mean = (all) => all.reduce((sum, one) => sum + one, 0) / all.length;
  const all = mean(fills);
  if (!(all > 0)) return [];
  const names = new Set(samples.flatMap(({ functions }) => [...functions.keys()]));
  return [...names].map((name) => {
    const shares = samples.map(({ functions, total }) => (total ? Math.min(1, (functions.get(name) ?? 0) / total) : 0));
    const share = mean(shares);
    const [both, own, other] = shares.reduce(([a, b, c], one, index) => [a + (one - share) * (fills[index] - all), b + (one - share) ** 2, c + (fills[index] - all) ** 2], [0, 0, 0]);
    const goes = own && other ? both / Math.sqrt(own * other) : 0;
    const possible = mean(shares.map((one, index) => Math.min(one * samples[index].accesses, fills[index]))) / all;
    return { name, share, score: Math.max(0, goes) * possible };
  }).filter((one) => one.score >= least).sort((one, other) => other.score - one.score);
}

module.exports = { countCalls, entered, rank, takeSuspects };
