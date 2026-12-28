// Stands for the cache counters of a chip, behind the scripts that the server sends to OpenOCD.
// Each read of all counters finds 500 more accesses and 5 more line fills. It notes every access.
'use strict';
const CacheCounters = require('../../web/cache-counters.js');

class FakeCache {
  constructor(target) {
    this.map = CacheCounters.of(target);
    this.core = this.map.cores[0];
    this.state = 'running';
    this.controls = this.map.controls.map(() => 0);
    this.step = [500, 9000, 7, 5, 1];
    this.touched = [];
    this.geometry = '0x80 0x4'; // 32 KB with lines of 32 bytes.
    this.refuse = null; // An address that cannot be written.
    this.reset();
  }

  reset() {
    this.controls.fill(0);
    this.values = Array(CacheCounters.size(this.map)).fill(0);
  }

  count() {
    for (const { control, mask, first, count } of this.map.units) {
      if ((this.controls[control] & mask) !== mask) continue;
      for (let at = 0; at < count; ++at) this.values[first + at] = Math.min(2 ** 32 - 1, this.values[first + at] + this.step[at]);
    }
  }

  index(address) {
    const index = this.map.controls.findIndex((one) => one.address === Number(address));
    if (index < 0) throw new Error(`${address} is no control register`);
    return index;
  }

  // The answer of OpenOCD, or null if the script is about something else.
  answer(text) {
    const caches = /^set lab_failed.*foreach at \{(.*?)\}|^set out \{\}; foreach at \{(.*?)\}/.exec(text);
    if (caches) {
      const wanted = this.map.caches.map(({ address }) => `0x${address.toString(16)}`).join(' ');
      if ((caches[1] ?? caches[2]) !== wanted) throw new Error('other registers were read');
      return this.geometry ? `0  ${this.map.caches.map(() => this.geometry).join(' ')}` : '1 Failed to read memory';
    }
    const [, always] = /elseif \{(\d) && .*foreach \{at count\}/.exec(text) ?? [];
    if (always) {
      if (!/lsearch \{(.*?)\}/.exec(text)[1].split(' ').includes(this.core)) return '0 other';
      if (always === '1' && this.state !== 'running') return '0 halted';
      const places = [...this.map.controls.map(({ address }) => [address, 1]), ...this.map.reads].map(([address, count]) => `0x${address.toString(16)} ${count}`).join(' ');
      if (!text.includes(`{${places}}`)) throw new Error('other registers were read');
      this.touched.push('read');
      if (this.broken) return '1 Failed to read memory';
      if (this.state === 'running') this.count();
      return `0  ${[...this.controls, ...this.values].map((one) => `0x${one.toString(16)}`).join(' ')}`;
    }
    const [, place, bits, others, clear] = /set now \[read_memory (\w+) 32 1\]; if \{\(\$now & (\w+)\) != \2\}.*\(\$now & (\w+)\) \| (\w+)\}/.exec(text) ?? [];
    if (place && Number(clear) & this.map.controls[this.index(place)].clear) {
      const control = this.index(place);
      this.before?.();
      if ((this.controls[control] & Number(bits)) !== Number(bits)) return '0 changed';
      if (Number(others) & this.map.controls[control].clear) throw new Error('a clear bit was kept');
      this.touched.push([place, 'clear']);
      for (const one of this.map.units) {
        if (one.control === control && (Number(clear) / 2 ** 16 & one.mask) === one.mask) this.values.fill(0, one.first, one.first + one.count);
      }
      return '0 done';
    }
    const [, address, watched, from, keep, to] = /set now \[read_memory (\w+) 32 1\]; if \{\(\$now & (\w+)\) != (\w+)\}.*\(\$now & (\w+)\) \| (\w+)\}/.exec(text) ?? [];
    if (!address) return null;
    const index = this.index(address);
    this.before?.();
    if (this.broken) return '1 Failed to read memory';
    if ((this.controls[index] & Number(watched)) !== Number(from)) return '0 changed';
    const value = ((this.controls[index] & Number(keep)) | Number(to)) >>> 0;
    this.touched.push([address, value]);
    if (this.stuck === Number(address)) return '0 stuck';
    if (this.refuse === Number(address)) return '1 Failed to write memory';
    if ((Number(keep) | Number(to)) & this.map.controls[index].clear) throw new Error('a clear bit was written');
    this.controls[index] = value;
    return '0 done';
  }
}

module.exports = FakeCache;
