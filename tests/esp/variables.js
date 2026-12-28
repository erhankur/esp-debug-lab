// Stands for variables in the RAM of a chip, behind the script that the server sends to OpenOCD.
// `words` gives the values that each address has one after the other, such as "0x40801000=0,1,2",
// and the last one comes again and again if it ends with a full stop. It notes every script.
'use strict';

class FakeVariables {
  constructor(words = '') {
    this.core = 'esp32c5';
    this.state = 'running';
    this.words = new Map(words.split(' ').filter(Boolean).map((one) => {
      const [address, list] = one.split('=');
      return [Number(address), { list: list.replace('.', '').split(',').map(Number), stays: list.endsWith('.'), at: 0 }];
    }));
    this.reads = 0;
    this.empty = 0; // Looks at the state alone.
    this.stale = 0; // So many values in a row are read while the app uses its cache.
    this.reply = null; // What comes instead of values.
  }

  next(address) {
    const word = this.words.get(address);
    if (!word) return 7;
    const { list, stays } = word;
    const at = word.at++;
    return list[stays ? Math.min(at, list.length - 1) : at % list.length];
  }

  // The answer of OpenOCD, or null if the script is about something else.
  answer(text) {
    const [, places, body] = /set out values; foreach \{at wanted\} \{(.*?\})?\} \{ (.*)append out/.exec(text) ?? [];
    if (body === undefined) return null;
    if (/write_memory|\bmw[bhwd]\b|\bhalt\b|\bresume\b|\breset\b|mem_access|targets/.test(text)) throw new Error('the monitor changed the chip');
    if (!/lsearch \{(.*?)\}/.exec(text)[1].split(' ').includes(this.core)) return '0 other';
    if (this.state !== 'running') return '0 halted';
    const addresses = [...(places ?? '').matchAll(/(0x\w+) \{(.*?)\}/g)].map(([, one, wanted]) => [Number(one), wanted]);
    if (addresses.length === 0) {
      this.empty += 1;
      return '0 values';
    }
    this.reads += 1;
    if (this.reply !== null) return this.reply;
    return `0 values ${addresses.map(([address, wanted]) => {
      const value = this.next(address);
      if (wanted && wanted !== `48 ${address - address % 64}`) throw new Error('another line was wanted');
      if (wanted && this.stale > 0) {
        this.stale -= 1;
        return '?';
      }
      return `0x${value.toString(16)}`;
    }).join(' ')}`;
  }
}

module.exports = FakeVariables;
