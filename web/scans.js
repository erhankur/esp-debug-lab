// Says what a JTAG scan is and what each of its bits means. An item has its kind `k`, its
// length `bits`, and `carrier`, the scan that brings its answer.
'use strict';
const Scans = {};
{
  Scans.nameOf = (item) => (item.k === 'access' ? `${item.write ? 'write' : 'read'} ${item.register}` : item.k === 'select' ? `select ${item.name}` : item.k === 'dtmcs' ? 'read dtmcs' : item.k === 'fetch' ? 'fetch an answer' : item.title ?? (item.name ? `read ${item.name}` : `a scan of ${item.bits} bits`));

  // What a scan sends, without the answer that it brings back.
  Scans.sends = (item) => (item.k === 'fetch' ? 'nothing new' : item.title || /^a scan/.test(Scans.nameOf(item)) ? `${item.bits} bits` : Scans.nameOf(item));

  // The parts of a scan in the order of its bits. The bits of other TAPs come before and after.
  Scans.parts = (item) => {
    const parts = [];
    const add = (name, size) => size > 0 && parts.push({ name, from: parts.reduce((sum, one) => sum + one.size, 0), size });
    if (item.k === 'select') {
      for (let at = 0; at < item.bits; at += 5) add(at === item.lead * 5 ? 'instruction' : 'other TAP', 5);
      return parts;
    }
    if (item.k !== 'access' && item.k !== 'fetch' && item.k !== 'dtmcs') return [{ name: 'bits', from: 0, size: item.bits }];
    add('other TAP', item.lead);
    if (item.k === 'dtmcs') add('dtmcs', 32);
    else for (const [name, size] of [['op', 2], ['data', 32], ['address', item.width]]) add(name, size);
    add('other TAP', item.bits - parts.at(-1).from - parts.at(-1).size);
    return parts;
  };

  // The parts as stretches of the clocks. `places` has the number of the bit at each clock.
  Scans.bands = (item, places) => Scans.parts(item).map(({ name, from, size }) => ({ name, from: places.indexOf(from), to: places.indexOf(from + size - 1) + 1 }));

  // The access whose answer comes back during this scan, or null.
  Scans.answered = (items, index) => {
    for (let at = index - 1; at >= 0 && index - at < 50; --at) if (items[at].carrier === index) return items[at];
    return null;
  };

  // What one bit of a scan means in what goes out and in what comes back. `registers` explains
  // the fields of the debug registers.
  Scans.meaning = (items, index, place, registers) => {
    const item = items[index];
    const part = Scans.parts(item).find((one) => place >= one.from && place < one.from + one.size);
    const bit = place - part.from;
    const name = part.size === 1 ? part.name : `${part.name}[${bit}]`;
    const field = (register) => {
      const found = registers[register.replace(/^progbuf\d+$/, 'progbuf')]?.fields?.find(([, high, low]) => bit <= high && bit >= low);
      return found ? `, in the field ${found[0]}` : '';
    };
    const plain = { other: `a bit for another TAP`, instruction: `bit ${bit} of the instruction for ${item.name}` };
    if (part.name === 'other TAP') return { name: 'other TAP', sent: plain.other, back: 'a bit from another TAP' };
    if (part.name === 'instruction') return { name, sent: plain.instruction, back: 'a fixed pattern of the instruction register' };
    if (part.name === 'bits') return { name, sent: `bit ${bit} of the scan`, back: `bit ${bit} of the scan` };
    if (part.name === 'dtmcs') return { name, sent: `bit ${bit} for dtmcs`, back: `bit ${bit} of dtmcs${field('dtmcs')}` };
    const before = Scans.answered(items, index);
    // A scan that asked for nothing has fetched the last answer already.
    const again = !before && items.slice(Math.max(0, index - 50), index).findLast((one) => one.k === 'access' || one.k === 'fetch')?.k === 'fetch';
    const verb = ['nothing new', 'a read', 'a write'][item.k === 'access' ? item.op : 0] ?? 'a reserved operation';
    if (part.name === 'op') return { name, sent: `bit ${bit} of the operation, which is ${verb}`, back: `bit ${bit} of the status${again ? ', which was fetched already' : ' of the access before'}` };
    if (part.name === 'address') return { name, sent: item.k === 'access' ? `bit ${bit} of the address of ${item.register}` : 'an address that nobody uses', back: `bit ${bit} of the address of the last access` };
    return {
      name,
      sent: item.k === 'access' && item.write ? `bit ${bit} for ${item.register}${field(item.register)}` : 'data that a read does not use',
      back: again ? 'nothing new, since the last answer was fetched already' : !before ? 'data of an earlier access that is not shown here' : before.write ? `bit ${bit} of the data that was written before` : `bit ${bit} of ${before.register}${field(before.register)}`,
    };
  };
}
if (typeof module !== 'undefined') module.exports = Scans;
