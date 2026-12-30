// Finds the steps of a recording that did not work, why, and which of them mattered. OpenOCD
// tries many things that a chip need not have, so a step that failed is normal as long as the
// command worked. Only how the command ended tells the difference.
'use strict';
const Failures = {};
{
  // The errors that a register can hold, each with the words for a row and the reason for its step.
  const holds = {
    abstractcs: [{ name: 'cmderr', shift: 8, mask: 7, codes: {
      1: ['busy', 'The chip had not finished what came before.'],
      2: ['not supported', 'The chip does not support this command of the debug module.'],
      3: ['exception'],
      4: ['wrong state', 'The hart was not in the right state for this.'],
      5: ['bus error', 'It ended with a bus error.'],
      7: ['other', 'The debug module gives no closer reason.'],
    } }],
    sbcs: [{ name: 'sberror', shift: 12, mask: 7, codes: {
      1: ['timeout', 'The system bus did not answer in time.'],
      2: ['bad address', 'Nothing is at this address on the system bus.'],
      3: ['wrong alignment', 'The address does not fit the size of the access.'],
      4: ['wrong size', 'The system bus does not support this size.'],
      7: ['other', 'The system bus gives no closer reason.'],
    } },
    { name: 'sbbusyerror', shift: 22, mask: 1, codes: { 1: ['too fast', 'The chip had not finished what came before.'] } }],
  };

  // The errors that the reads of a step show, and the writes that clear one of them. Ones clear
  // an error, and only if they cover all its bits.
  function mark(group, items, marks) {
    const errors = [];
    const open = {};
    for (const index of group.items) {
      const { k, register, write, data, answer } = items[index];
      if (k !== 'access' || !holds[register]) continue;
      if (write) {
        if (answer?.op) continue;
        for (const { name, shift } of holds[register]) {
          const bits = (open[name] ?? 0) << shift;
          if (!bits || (data & bits) !== bits) continue;
          marks.set(index, { clears: true });
          open[name] = 0;
        }
      } else if (answer?.op === 0) {
        const found = [];
        for (const { name, shift, mask, codes } of holds[register]) {
          const code = open[name] = answer.data >>> shift & mask;
          const [short, why] = codes[code] ?? ['reserved', 'The debug specification gives this code no meaning.'];
          if (code) found.push({ name, code, short, why, proof: index, label: mask > 1 ? `${name} ${code}` : name });
        }
        if (found.length) marks.set(index, { errors: found });
        errors.push(...found);
      }
    }
    return errors;
  }

  // Why the chip stopped with an exception, as far as the step tells.
  const exception = (group) => (group.kind === 'memory' ? `The target answered with an exception. It cannot ${group.store ? 'write' : 'read'} this address now.`
    : group.kind === 'register' ? 'The target answered with an exception. Most likely it does not have this register.' : 'The program that OpenOCD ran on the target stopped with an exception.');

  // What went wrong in a step, or null. `busy` means that OpenOCD was only too fast, `code` is
  // the number that the chip gave, and `proof` is the access that showed it.
  function look(group, items, trouble, errors) {
    if (trouble) return { short: `${trouble} USB ${trouble === 1 ? 'transfer' : 'transfers'} failed`, why: 'The USB cable or the adapter did not carry it.', usb: true };
    const command = errors.find((one) => one.name === 'cmderr' && one.code !== 1);
    if (command) return { ...command, why: command.why ?? exception(group) };
    const bus = errors.find((one) => one.name === 'sberror');
    if (bus) return { ...bus, short: 'bus error' };
    if (group.items.some((index) => items[index].k === 'access' && items[index].answer?.op === 2)) return { short: 'refused', why: 'The debug module refused the access.' };
    const [early] = errors;
    if (group.busy || early) return { short: 'too fast, the chip was still busy', why: 'The chip had not finished what came before.', busy: true, proof: early?.proof, label: early?.label };
    return null;
  }

  // Two steps with the same aim are two ways to do one thing.
  const aim = (group) => (group.address !== undefined ? `${group.store ? 'write' : 'read'} ${group.address}` : group.number !== undefined ? `${group.writes ? 'write' : 'read'} register ${group.number}` : group.kind === 'control' ? group.text : null);

  // Gives each failed step under its number, and the number of the one to look at first, or
  // null. `ended` is 'failed', 'worked' or, for a file, 'unknown'. `marks` has the accesses that
  // show or clear an error.
  Failures.find = ({ groups, items, trouble, kind, failed }) => {
    const ended = kind === 'capture' ? 'unknown' : failed ? 'failed' : 'worked';
    const order = groups.map((_, number) => number).sort((one, other) => groups[one].from - groups[other].from || one - other);
    const steps = new Map();
    const marks = new Map();
    for (const number of order) {
      const found = look(groups[number], items, trouble?.get(number), mark(groups[number], items, marks));
      if (found) steps.set(number, found);
    }
    let first = null;
    if (ended !== 'worked') {
      // What worked later, in the same or in another way, is not the reason.
      const done = new Set();
      const open = [];
      for (const number of order.toReversed()) {
        const name = aim(groups[number]);
        if (!steps.has(number)) done.add(name);
        else if (name === null || !done.has(name)) open.push(number);
      }
      const serious = open.filter((number) => !steps.get(number).busy);
      const candidates = serious.length ? serious : open;
      const [last] = candidates;
      if (last !== undefined) {
        // The other ways that OpenOCD tried before for the same thing belong to it.
        const name = aim(groups[last]);
        first = name === null ? last : candidates.findLast((number) => aim(groups[number]) === name);
        // If OpenOCD went on with something else, nothing says that it mattered. After a command
        // that failed it still puts registers back.
        const rest = ended === 'failed' ? ['control', 'register', 'fence'] : ['control'];
        if (order.slice(order.indexOf(last) + 1).some((number) => !rest.includes(groups[number].kind))) first = null;
      }
    }
    return { ended, steps, first, marks };
  };
}
if (typeof module !== 'undefined') module.exports = Failures;
