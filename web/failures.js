// Finds the steps of a recording that did not work, why, and which of them mattered. OpenOCD
// tries many things that a chip need not have, so a step that failed is normal as long as the
// command worked. Only how the command ended tells the difference.
'use strict';
const Failures = {};
{
  const commands = {
    2: 'The chip does not support this command of the debug module.',
    4: 'The hart was not in the right state for this.',
    5: 'It ended with a bus error.',
  };
  const buses = { 1: 'The system bus did not answer in time.', 2: 'Nothing is at this address on the system bus.', 3: 'The address does not fit the size of the access.', 4: 'The system bus does not support this size.' };

  // Why the chip stopped with an exception, as far as the step tells.
  const exception = (group) => (group.kind === 'memory' ? `The chip answered with an exception. It cannot ${group.store ? 'write' : 'read'} this address now.`
    : group.kind === 'register' ? 'The chip answered with an exception. Most likely it does not have this register.' : 'The program that OpenOCD ran on the chip stopped with an exception.');

  // What went wrong in a step, or null. `busy` means that OpenOCD was only too fast, and `code` is
  // the number that the chip gave.
  function look(group, items, trouble) {
    if (trouble) return { short: `${trouble} USB ${trouble === 1 ? 'transfer' : 'transfers'} failed`, why: 'The USB cable or the adapter did not carry it.', usb: true };
    const reads = group.items.map((index) => items[index]).filter((one) => one.k === 'access' && !one.write && one.answer?.op === 0);
    const errors = (register, shift) => reads.filter((one) => one.register === register).map((one) => one.answer.data >>> shift & 7).filter(Boolean);
    const [command] = errors('abstractcs', 8).filter((one) => one !== 1);
    const [bus] = errors('sbcs', 12);
    const early = reads.some((one) => one.register === 'sbcs' && one.answer.data >>> 22 & 1);
    if (command) return { code: command, short: { 2: 'not supported', 3: 'exception', 4: 'wrong state', 5: 'bus error' }[command] ?? 'failed', why: command === 3 ? exception(group) : commands[command] ?? 'The debug module gives no closer reason.' };
    if (bus) return { code: bus, short: 'bus error', why: buses[bus] ?? 'The system bus gives no closer reason.' };
    if (group.items.some((index) => items[index].k === 'access' && items[index].answer?.op === 2)) return { short: 'refused', why: 'The debug module refused the access.' };
    if (group.busy || early || errors('abstractcs', 8).length) return { short: 'too fast, the chip was still busy', why: 'The chip had not finished what came before.', busy: true };
    return null;
  }

  // Two steps with the same aim are two ways to do one thing.
  const aim = (group) => (group.address !== undefined ? `${group.store ? 'write' : 'read'} ${group.address}` : group.number !== undefined ? `${group.writes ? 'write' : 'read'} register ${group.number}` : group.kind === 'control' ? group.text : null);

  // Gives each failed step under its number, and the number of the one to look at first, or
  // null. `ended` is 'failed', 'worked' or, for a file, 'unknown'.
  Failures.find = ({ groups, items, trouble, kind, failed }) => {
    const ended = kind === 'capture' ? 'unknown' : failed ? 'failed' : 'worked';
    const order = groups.map((_, number) => number).sort((one, other) => groups[one].from - groups[other].from || one - other);
    const steps = new Map();
    for (const number of order) {
      const found = look(groups[number], items, trouble?.get(number));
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
    return { ended, steps, first };
  };
}
if (typeof module !== 'undefined') module.exports = Failures;
