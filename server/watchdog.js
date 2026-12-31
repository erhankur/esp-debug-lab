// Says why a watchdog fired, from the tasks and the RAM of the app at that time. ESP-IDF names the task
// that did not reset the watchdog in time, and often another one is to blame.
'use strict';
const { placeOf } = require('./waits.js');

// Null if the app did not crash by a watchdog, or if the core dump does not have what it needs.
// `state` is ready, delayed, blocked or running, and is missing for a task that nobody can find.
function readWatchdog({ tasks = [], watchdog }, report) {
  if (!watchdog) return null;
  const { late, running, critical, interrupt } = watchdog;
  const about = (address, core) => {
    const one = tasks.find(({ task }) => task === address);
    const { state, ticks, priority, core: own } = one ?? {};
    return { task: one?.name ?? null, core, ...(one && { priority, own, state: state === 'suspended' ? 'blocked' : state, ...(ticks !== undefined && { ticks }) }), ...placeOf(address, report) };
  };
  if (/^Crash: Task watchdog/m.test(report.text)) {
    if (!late?.length || !running) return null;
    // Another task can wait for one of these.
    const known = new Set([...running, ...late.map((one) => one.task)]);
    const ready = tasks.filter((one) => one.state === 'ready' && one.priority > 0 && !known.has(one.task)).map((one) => one.name);
    return { kind: 'task', ...(ready.length && { ready }), running: running.map((one, core) => ({ ...about(one, core), state: 'running' })), late: late.map((one) => {
      if (one.user !== undefined) return { user: one.user };
      const core = running.indexOf(one.task);
      return { ...about(one.task, core < 0 ? null : core), ...(core >= 0 && { state: 'running' }) };
    }) };
  }
  const core = /^Crash: Interrupt wdt timeout on CPU(\d)/m.exec(report.text)?.[1];
  if (!core || !running?.[core] || !critical || !interrupt) return null;
  return { kind: 'interrupt', inside: interrupt[core] ? 'interrupt' : critical[core] ? 'critical' : 'off', running: [{ ...about(running[core], Number(core)), state: 'running' }] };
}

module.exports = { readWatchdog };
