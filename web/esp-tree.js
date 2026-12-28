// Puts the steps, their JTAG accesses and the USB transfers that carried them into one tree.
// Accesses that began in the same transfer form a bundle. Each transfer stands at one place
// only, below the first bundle that began in it, so that its time is never counted twice.
'use strict';
const EspTree = {};
{
  EspTree.build = ({ entries, items, groups }) => {
    const groupOf = new Int32Array(items.length).fill(-1);
    for (const [number, group] of groups.entries()) for (const index of group.items) groupOf[index] = number;
    const bundleOf = new Int32Array(items.length).fill(-1);
    const bundles = [];
    for (const [number, group] of groups.entries()) {
      let now = null;
      for (const index of group.items) {
        const item = items[index];
        // This scan only carries the answer that stands beside its question.
        const silent = item.k === 'fetch' && groupOf[item.for] === number;
        if (!now || (!silent && item.from !== now.from)) {
          now = { group: number, items: [], from: item.from, first: -1, last: -1 };
          bundles.push(now);
        }
        if (!silent) now.items.push(index);
        bundleOf[index] = bundles.length - 1;
      }
    }
    const begins = new Int32Array(entries.length).fill(-1);
    for (const [number, { from }] of bundles.entries()) if (begins[from] < 0) begins[from] = number;
    // A transfer without a beginning of its own goes on with the bundle before it. After a
    // loss nobody knows what a transfer belongs to.
    const owner = new Int32Array(entries.length).fill(-1);
    let last = -1;
    for (const [index, { way, lost }] of entries.entries()) {
      if (way === 'break') last = -1;
      if (way !== 'out' && way !== 'in') continue;
      if (begins[index] >= 0) last = begins[index];
      else if (way === 'out' && lost) last = -1;
      owner[index] = last;
      if (last < 0) continue;
      const bundle = bundles[last];
      if (bundle.first < 0) bundle.first = index;
      bundle.last = index;
    }
    const order = groups.map((group, number) => ({ number, from: items[group.items[0]].from })).sort((one, other) => one.from - other.from || one.number - other.number);
    const parts = groups.map(() => []);
    for (const [number, { group }] of bundles.entries()) parts[group].push(number);
    return { groupOf, bundleOf, bundles, owner, order, parts };
  };

  // Whether a transfer went wrong. An answer may be shorter than what was asked for, but
  // everything that is sent has to be accepted.
  EspTree.wrong = (one) => !(one.drain && !one.done) && (Boolean(one.result) || Boolean(one.bad) || (one.way === 'out' && one.done < one.size));

  // Whether the adapter took the rest of a transfer in the calls after it. Only a capture file
  // has the numbers that tell this.
  EspTree.resumed = (entries, index) => {
    const { way, queue, result, bad, size, offset, done } = entries[index];
    if (way !== 'out' || result !== 0 || bad || queue === undefined) return false;
    let at = offset + done;
    for (const one of entries.slice(index + 1)) {
      if (one.way === 'break') return false;
      if (one.way !== 'out') continue;
      if (one.queue !== queue || one.offset !== at || one.result !== 0 || one.bad) return false;
      at += one.done;
      if (at === offset + size) return true;
    }
    return false;
  };

  // The rows of the list, from top to bottom, as two plain arrays, since there can be hundreds
  // of thousands. `open` holds the steps and the bundles that are open.
  const kinds = { entry: 0, group: 1, item: 2, usb: 3, elsewhere: 4 };
  EspTree.rows = ({ entries, tree }, open) => {
    const { bundles, owner, order, parts } = tree;
    const kind = [];
    const ref = [];
    const add = (what, index) => {
      kind.push(what);
      ref.push(index);
    };
    let at = 0;
    const loose = (end) => {
      for (; at < end; ++at) if (owner[at] < 0) add(kinds.entry, at);
    };
    for (const { number, from } of order) {
      loose(from);
      add(kinds.group, number);
      if (!open.groups.has(number)) continue;
      for (const part of parts[number]) {
        const bundle = bundles[part];
        loose(bundle.from); // A mark can lie inside a step.
        for (const index of bundle.items) add(kinds.item, index);
        if (!open.bundles.has(part)) continue;
        if (bundle.first < 0) add(kinds.elsewhere, part);
        else for (let index = bundle.first; index <= bundle.last; ++index) if (owner[index] === part) add(kinds.usb, index);
      }
    }
    loose(entries.length);
    return { kind, ref };
  };
  EspTree.kinds = kinds;
}
if (typeof module !== 'undefined') module.exports = EspTree;
