// Puts the steps of two recordings side by side and finds where they first differ. Steps are
// matched by what they do and by their order. Times never count, since no two runs are equal.
'use strict';
const Compare = {};
{
  // More steps than this are not matched, since the work grows with the square of it.
  const most = 3000;

  // What a step does, without the value that it writes.
  const nameOf = (group) => group.text.replace(/ = 0x[0-9a-f]+/, '');
  // Steps of one sort can be the same attempt with another address or register.
  const sortOf = (group) => `${group.kind} ${group.store ?? ''} ${group.writes ?? ''}`;

  // Whether the hart was halted when the step ended, if the step looked.
  const stateOf = (items, group) => {
    const status = group.items.map((index) => items[index]).findLast((one) => one.register === 'dmstatus' && !one.write && one.answer?.op === 0)?.answer.data;
    return status === undefined || status === null ? null : status >>> 9 & 1 ? 'halted' : status >>> 11 & 1 ? 'runs' : 'not available';
  };
  // The values that a step wrote and the ones that it got back.
  const valuesOf = (items, group) => group.items.map((index) => items[index])
    .filter((one) => (one.k === 'access' && /^(data\d+|sbdata\d+)$/.test(one.register)) || (one.k === 'scan' && group.kind === 'chain'))
    .map((one) => (one.k === 'scan' ? one.got : one.write ? one.data : one.answer?.data)).join();
  // Whether the recording has the answer to everything that the step read.
  const answered = (items, group) => group.items.map((index) => items[index]).every((one) => one.k !== 'access' || one.write || Boolean(one.answer));
  // Doing one of these again can change something in the chip.
  const acts = /^(write|run) |, then run /;

  // Why two steps that do the same did not go the same way, or null.
  function reason(one, other) {
    if (one.failure !== other.failure || one.answered !== other.answered) return 'result';
    if (one.size !== other.size) return 'size';
    if (one.state !== other.state && one.state && other.state) return 'state';
    // A step that failed has no values worth a look.
    return !one.failure && one.values !== other.values ? 'value' : null;
  }

  // The longest row of equal names that both have, as pairs of places.
  function common(one, other) {
    const width = other.length + 1;
    const length = new Uint16Array((one.length + 1) * width);
    for (let a = one.length - 1; a >= 0; --a) {
      for (let b = other.length - 1; b >= 0; --b) {
        length[a * width + b] = one[a].name === other[b].name ? length[(a + 1) * width + b + 1] + 1 : Math.max(length[(a + 1) * width + b], length[a * width + b + 1]);
      }
    }
    const pairs = [];
    for (let a = 0, b = 0; a < one.length && b < other.length;) {
      if (one[a].name === other[b].name) pairs.push([a++, b++]);
      else if (length[(a + 1) * width + b] >= length[a * width + b + 1]) ++a;
      else ++b;
    }
    return pairs;
  }

  // Steps between two matches. Those of one sort stand beside each other.
  function between(one, other) {
    const rows = [];
    for (const step of one) {
      const at = other.findIndex((its) => its.sort === step.sort);
      if (at < 0) rows.push([step, null]);
      else {
        rows.push(...other.splice(0, at).map((its) => [null, its]), [step, other.shift()]);
      }
    }
    return [...rows, ...other.map((its) => [null, its])];
  }

  const failureOf = (one) => (one ? `${one.short} ${one.code ?? ''}` : null);
  const stepsOf = ({ groups, items, failures }) => groups.map((group, number) => ({
    number, from: group.from, name: nameOf(group), sort: sortOf(group), failure: failureOf(failures?.steps.get(number)), size: group.size, acts: acts.test(group.text), answered: answered(items, group), state: stateOf(items, group), values: valuesOf(items, group),
  })).sort((one, other) => one.from - other.from || one.number - other.number);

  // Marks that both files have in the same order cut them into parts that belong together.
  function parts(one, other) {
    const marks = ({ entries }) => entries.flatMap(({ way, text }, index) => (way === 'mark' ? [{ text, index }] : []));
    const [mine, its] = [marks(one), marks(other)];
    const same = mine.length === its.length && mine.every(({ text }, index) => text === its[index].text);
    const cut = (steps, list) => [...list, { index: Infinity }].map(({ index }, at) => steps.filter(({ from }) => from < index && (at === 0 || from >= list[at - 1].index)));
    const [first, second] = [stepsOf(one), stepsOf(other)];
    if (!same) return [[first, second]];
    const rest = cut(second, its);
    return cut(first, mine).map((steps, at) => [steps, rest[at]]);
  }

  // Gives rows of `{ a, b, reason }` with the number of a step on each side, or null. The
  // reason is null if both sides are the same. `first` is the row to look at first, or null.
  Compare.runs = (one, other) => {
    const rows = [];
    let cut = false;
    const add = (a, b) => {
      let why = a && b ? a.name === b.name ? reason(a, b) : 'other' : 'only';
      // OpenOCD often asks the same thing again until the chip is ready.
      const last = rows.at(-1);
      const one = a ?? b;
      const before = a ? last?.first : last?.second;
      if (why === 'only' && !one.failure && !one.acts && before?.name === one.name && before.size === one.size) why = 'again';
      rows.push({ a: a?.number ?? null, b: b?.number ?? null, reason: why, first: a ?? last?.first, second: b ?? last?.second });
    };
    for (const [all, rest] of parts(one, other)) {
      let start = 0;
      while (start < all.length && start < rest.length && all[start].name === rest[start].name) {
        add(all[start], rest[start]);
        ++start;
      }
      let end = 0;
      while (end < all.length - start && end < rest.length - start && all.at(-1 - end).name === rest.at(-1 - end).name) ++end;
      const [mine, its] = [all.slice(start, all.length - end), rest.slice(start, rest.length - end)];
      if (mine.length > most || its.length > most) {
        cut = true;
        mine.length = Math.min(mine.length, most);
        its.length = Math.min(its.length, most);
      }
      let [a, b] = [0, 0];
      for (const [x, y] of [...common(mine, its), [mine.length, its.length]]) {
        for (const pair of between(mine.slice(a, x), its.slice(b, y))) add(...pair);
        if (x < mine.length && y < its.length) add(mine[x], its[y]);
        [a, b] = [x + 1, y + 1];
      }
      if (cut) break;
      for (let at = end; at > 0; --at) add(all.at(-at), rest.at(-at));
    }
    // A value such as the pc is seldom the same twice, so it counts only if nothing else differs.
    const find = (...reasons) => rows.findIndex((row) => reasons.includes(row.reason));
    const [real, value] = [find('only', 'other', 'result', 'size', 'state'), find('value')];
    const first = real >= 0 ? real : value >= 0 ? value : null;
    return { rows: rows.map(({ a, b, reason: why }) => ({ a, b, reason: why })), first, cut };
  };
}
if (typeof module !== 'undefined') module.exports = Compare;
