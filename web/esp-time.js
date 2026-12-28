// Says where the time of one recorded command went. It cuts the command into stretches that
// follow each other without a gap, so that every sum is the length of the command again.
'use strict';
const EspTime = {};
{
  const { build } = typeof EspTree === 'undefined' ? require('./esp-tree.js') : EspTree;
  // OpenOCD does not say when it waits on purpose. Without a transfer for this long, it
  // probably did, such as in the sleep of a reset script.
  const longPause = 5000;
  const causes = {
    watchdogs: 'Switching watchdogs off',
    control: 'Halting, running, asking for the state',
    registers: 'Registers',
    triggers: 'Breakpoint units',
    memory: 'Memory',
    other: 'Other accesses',
    lost: 'Traffic that is not decoded',
    adapter: 'Setting up the adapter',
    openocd: 'OpenOCD before and after the traffic',
    pause: 'Pauses without traffic',
  };
  const kinds = { wait: 'Waiting for the answer', work: 'OpenOCD preparing and sending', pause: 'Pauses without traffic',
    out: 'In calls that send', in: 'In calls that read', control: 'In calls that set up the adapter', between: 'Between the calls' };

  const causeOf = ({ groups, entries, tree }, entry) => {
    if (entries[entry].way === 'control') return 'adapter';
    const part = tree.owner[entry];
    return part >= 0 ? groups[tree.bundles[part].group].cause : entries[entry].lost ? 'lost' : 'other';
  };

  // A capture file has the time before and after each call, so nothing has to be assumed. The
  // time between two calls counts for the later one, since OpenOCD prepares it there.
  function calls(command) {
    const { entries, tree, time } = command;
    const result = [];
    let from = 0;
    let before = false; // Whether there was a call already.
    for (const [entry, one] of entries.entries()) {
      if (one.called === undefined) continue;
      const part = tree.owner[entry];
      const group = part >= 0 ? tree.bundles[part].group : null;
      const called = Math.max(from, one.called);
      const to = Math.max(called, one.t);
      const cause = causeOf(command, entry);
      if (called > from) {
        const long = called - from > longPause;
        result.push({ from, to: called, kind: 'between', entry: null, group: long || !before ? null : group, part: long || !before ? -1 : part, cause: !before ? 'openocd' : long ? 'pause' : cause });
      }
      result.push({ from: called, to, kind: one.way, entry, group, part, cause });
      from = to;
      before = true;
    }
    if (from < time) result.push({ from, to: time, kind: 'between', entry: null, group: null, part: -1, cause: 'openocd' });
    return result;
  }

  // An entry is written when its transfer has ended. So the time before it is spent on it.
  EspTime.stretches = (one) => {
    const command = one.tree ? one : { ...one, tree: build(one) };
    if (command.kind === 'capture') return calls(command);
    const { bundles, owner } = command.tree;
    const result = [];
    let from = 0;
    for (const [entry, one] of command.entries.entries()) {
      const to = Math.max(from, one.t);
      let kind = one.way === 'in' ? 'wait' : 'work';
      if (kind === 'work' && to - from > longPause) kind = 'pause';
      const part = owner[entry];
      const cause = kind === 'pause' ? 'pause' : entry === 0 ? 'openocd' : causeOf(command, entry);
      result.push({ from, to, kind, entry, group: part >= 0 ? bundles[part].group : null, part, cause });
      from = to;
    }
    if (from < command.time) result.push({ from, to: command.time, kind: 'work', entry: null, group: null, part: -1, cause: 'openocd' });
    return result;
  };

  EspTime.summary = (command) => {
    const stretches = command.stretches ?? EspTime.stretches(command);
    const sums = (key) => {
      const map = new Map();
      let last = null; // The way of the last call that moved something.
      for (const one of stretches) {
        const found = map.get(one[key]) ?? { name: one[key], time: 0, trips: 0 };
        found.time += one.to - one.from;
        const { way, drain } = command.entries[one.entry] ?? {};
        if (way === 'in' && !drain && last !== 'in') ++found.trips;
        if (way === 'in' || way === 'out') last = way;
        map.set(one[key], found);
      }
      return [...map.values()].map((one) => ({ ...one, share: command.time ? one.time / command.time : 0 })).sort((one, other) => other.time - one.time);
    };
    const total = (way) => command.entries.filter((one) => one.way === way).reduce((sum, one) => sum + one.done, 0);
    const clocks = command.entries.reduce((sum, one) => sum + (one.clocks ?? 0), 0);
    const byCause = sums('cause');
    return {
      time: command.time, causes: byCause, kinds: sums('kind'), trips: byCause.reduce((sum, one) => sum + one.trips, 0),
      sent: total('out'), received: total('in'), clocks,
      // The least time that the clocks alone need, in microseconds.
      least: command.speed ? clocks / command.speed * 1000 : null,
      lost: command.entries.filter((one) => one.lost).length,
    };
  };

  // Everything that the page needs to draw a recording.
  EspTime.prepare = (recording) => {
    recording.tree = build(recording);
    recording.stretches = EspTime.stretches(recording);
    recording.sum = EspTime.summary(recording);
    return recording;
  };
  Object.assign(EspTime, { causes, kinds });
}
if (typeof module !== 'undefined') module.exports = EspTime;
