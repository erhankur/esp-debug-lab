// Reads a USB/JTAG capture that OpenOCD wrote, the .oujt file, and turns it into a recording
// as the ESP debug page shows it. FORMAT.md of ESP Trace Viewer describes the file. Every whole
// record before a damage is used, and what is missing is said.
'use strict';
const EspCapture = {};
{
  const magic = [0x89, 0x4f, 0x55, 0x4a, 0x54, 0x0d, 0x0a, 0x1a];
  const none = 0xffffffff;
  const bypass = 0x1f;
  const ways = { 1: 'out', 2: 'in', 3: 'control', 4: 'control' };
  const kinds = { 1: 'Bulk OUT', 2: 'Bulk IN', 3: 'Control OUT', 4: 'Control IN' };
  const reasons = { 1: 'Flush', 2: 'Buffer full', 3: 'IN high water', 4: 'Response', 5: 'Drain' };
  const results = { 0: 'OK', '-1': 'IO', '-2': 'INVALID_PARAM', '-3': 'ACCESS', '-4': 'NO_DEVICE', '-5': 'NOT_FOUND', '-6': 'BUSY', '-7': 'TIMEOUT', '-8': 'OVERFLOW',
    '-9': 'PIPE', '-10': 'INTERRUPTED', '-11': 'NO_MEM', '-12': 'NOT_SUPPORTED', '-99': 'OTHER' };
  const states = ['Test-Logic-Reset', 'Run-Test/Idle', 'Select-DR-Scan', 'Capture-DR', 'Shift-DR', 'Exit1-DR', 'Pause-DR', 'Exit2-DR', 'Update-DR',
    'Select-IR-Scan', 'Capture-IR', 'Shift-IR', 'Exit1-IR', 'Pause-IR', 'Exit2-IR', 'Update-IR'];
  const breaks = {
    1: ['The recording began in the middle of the traffic', 'the recording began in the middle of the traffic'],
    2: ['USB recovery started', 'the adapter had to be opened again'],
    3: ['USB recovery succeeded', 'the adapter had to be opened again'],
    4: ['USB recovery failed', 'the adapter could not be opened again'],
  };
  const requests = { 0: 'SETDIV', 1: 'SETIO', 2: 'GETTDO', 3: 'SET_CHIPID' };
  const shortest = { 1: 8, 2: 16, 3: 64, 4: 24, 5: 8, 6: 16, 7: 48 };
  const digits = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));
  const hexOf = (bytes) => {
    let text = '';
    for (const byte of bytes) text += digits[byte];
    return text;
  };

  // The setup packet of a control transfer. Vendor requests are those of the adapter.
  function setupOf(view, at) {
    const [type, request, value, index, length] = [view.getUint8(at), view.getUint8(at + 1), view.getUint16(at + 2, true), view.getUint16(at + 4, true), view.getUint16(at + 6, true)];
    const vendor = (type & 0x60) === 0x40;
    const name = vendor ? requests[request] : (type & 0x60) === 0 && request === 6 ? 'GET_DESCRIPTOR' : undefined;
    return { type, request, value, index, length, name: name ?? `request ${request}`, vendor };
  }

  // Splits the file into records. Times stay whole numbers of nanoseconds until the first one
  // is known, since they are too large for a plain number.
  EspCapture.read = (buffer) => {
    const all = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const view = new DataView(all.buffer, all.byteOffset, all.byteLength);
    if (all.length < 16 || magic.some((one, at) => all[at] !== one)) throw new Error('This is no USB/JTAG capture of OpenOCD. Such a file is written by "espusbjtag capture" and usually ends in .oujt.');
    const [major, minor, flags] = [view.getUint16(8, true), view.getUint16(10, true), view.getUint32(12, true)];
    if (major !== 0) throw new Error(`This capture has format version ${major}.${minor}. ESP Debug Lab reads version 0, so it needs an update for this file.`);
    if (flags & 4) throw new Error('This capture was written in ring mode, where old records are overwritten. ESP Debug Lab cannot read that.');
    const text = new TextDecoder();
    const result = { version: `${major}.${minor}`, bare: (flags & 1) === 1, synthetic: (flags & 2) === 2, outcome: 'incomplete', records: 0, unknown: 0, events: [], sessions: [], chains: [], end: null, clock: null };
    const time = (at) => view.getBigUint64(at, true);
    const damaged = () => {
      result.outcome = 'malformed';
      return result;
    };
    let expected = 0;
    for (let at = 16; at + 16 <= all.length;) {
      const [type, length, sequence, body] = [view.getUint16(at, true), view.getUint32(at + 4, true), view.getUint32(at + 8, true), at + 16];
      if (body + length > all.length) return result;
      if (length < (shortest[type] ?? 0)) return damaged();
      if (sequence !== expected && type !== 7) result.events.push({ way: 'break', start: null, text: 'Records are missing here', loses: 'records are missing in the file' });
      expected = sequence + 1;
      if (type === 1) {
        const values = text.decode(all.subarray(body + 8, body + length)).split('\n').map((line) => /^([^=]+)=(.*)$/.exec(line)).filter(Boolean).map(([, key, value]) => [key, value]);
        result.sessions.push({ start: time(body), values });
      } else if (type === 2) {
        const chain = { start: time(body), state: view.getUint8(body + 8), taps: [], before: result.events.length };
        let place = body + 16;
        for (let left = view.getUint16(body + 10, true); left > 0; --left) {
          if (place + 32 > body + length) return damaged();
          const [marks, size] = [view.getUint8(place + 2), view.getUint8(place + 3)];
          const next = place + 32 + Math.ceil(size / 8) * 8;
          if (next > body + length) return damaged();
          chain.taps.push({ length: view.getUint16(place, true), enabled: (marks & 1) === 1, instruction: marks & 2 ? Number(view.getBigUint64(place + 16, true)) : null, bypassed: (marks & 6) === 6,
            expects: marks & 8 ? view.getUint32(place + 4, true) : null, code: marks & 16 ? view.getUint32(place + 8, true) : null, name: text.decode(all.subarray(place + 32, place + 32 + size)) });
          place = next;
        }
        result.chains.push(chain);
      } else if (type === 3) {
        const [requested, actual, outcome, size, kind, reason] = [view.getUint32(body + 16, true), view.getUint32(body + 20, true), view.getInt32(body + 24, true), view.getUint32(body + 60, true), view.getUint8(body + 48), view.getUint8(body + 50)];
        const way = ways[kind] ?? 'control';
        if (64 + size > length || (!result.bare && way !== 'control' && size < actual)) return damaged();
        const payload = all.subarray(body + 64, body + 64 + size);
        const queue = view.getUint32(body + 32, true);
        const event = { way, start: time(body), stop: time(body + 8), done: actual, size: requested, result: outcome, bytes: hexOf(way === 'out' ? payload.subarray(0, actual) : payload),
          kind: kinds[kind] ?? `Kind ${kind}`, purpose: reasons[reason] ?? (reason ? `Reason ${reason}` : ''), endpoint: view.getUint8(body + 49), timeout: view.getUint32(body + 28, true), queue: queue === none ? null : queue,
          flush: view.getUint32(body + 36, true), offset: view.getUint32(body + 40, true), bits: view.getUint32(body + 44, true) };
        if (way === 'out' && size > actual) event.refused = hexOf(payload.subarray(actual));
        if (reason === 5) event.drain = true;
        if (way === 'control') {
          const setup = setupOf(view, body + 52);
          Object.assign(event, { setup, purpose: setup.name });
          // The pins move without the command stream, so nobody knows where the TAPs are.
          if (setup.name === 'SETIO') event.loses = 'the JTAG pins were set directly';
        }
        result.events.push(event);
      } else if (type === 4) result.clock ??= { utc: view.getBigInt64(body + 8, true), start: time(body), stop: time(body + 16) };
      else if (type === 5) result.events.push({ way: 'mark', start: time(body), text: text.decode(all.subarray(body + 8, body + length)) });
      else if (type === 6) {
        const reason = view.getUint16(body + 8, true);
        const [words, why] = breaks[reason] ?? [`A break with reason ${reason}`, 'the recording has a break here'];
        result.events.push({ way: 'break', start: time(body), text: words, loses: why });
      } else if (type === 7) {
        const lost = Number(view.getBigUint64(body + 16, true));
        result.end = { start: time(body), lost, bytes: Number(view.getBigUint64(body + 24, true)), first: lost ? time(body + 32) : null, breaks: view.getUint32(body + 44, true) };
        ++result.records;
        result.outcome = Math.ceil((body + length) / 8) * 8 < all.length ? 'malformed' : 'complete';
        return result;
      } else ++result.unknown;
      ++result.records;
      at = Math.ceil((body + length) / 8) * 8;
    }
    return result;
  };

  // How the TAPs stood before the first command. A chain that comes later only says what is
  // on the wire, and that is read again from each instruction scan.
  function startOf({ events, chains }) {
    const first = events.findIndex((one) => one.way === 'out');
    const chain = chains.findLast((one) => first < 0 || one.before <= first);
    const unknown = { lost: 'the state of the TAPs is not known here' };
    if (!chain) return unknown;
    const taps = chain.taps.filter((one) => one.enabled);
    if (taps.some((one) => one.length !== 5)) return { odd: 'ESP Debug Lab knows only TAPs with instructions of 5 bits, and this wire has others' };
    const active = taps.filter((one) => one.instruction !== null && !one.bypassed);
    if (chain.state > 15 || !taps.length || active.length > 1 || taps.some((one) => one.instruction === null)) return unknown;
    // Before OpenOCD has chosen a register every TAP can be in bypass. The first instruction
    // scan then says which TAP is meant, and no data scan before it reaches the debug module.
    const lead = Math.max(0, taps.indexOf(active[0]));
    return { lead, tail: taps.length - lead - 1, state: chain.state, instruction: active[0]?.instruction ?? bypass };
  }

  // What is missing or unusual in the file, each in a sentence.
  function warnings(file) {
    const { outcome, end, bare, unknown, version } = file;
    const list = [];
    if (outcome === 'incomplete') list.push('The file ends before its last record, so the end of the recording is missing.');
    if (outcome === 'malformed') list.push(end ? 'The file goes on after its last record. That part is not shown.' : 'A record in the file is damaged. Only what stands before it is shown.');
    if (end?.lost) list.push(`OpenOCD's buffer was full, so ${end.lost === 1 ? 'the last record is' : `the last ${end.lost} records are`} missing${end.breaks ? ', among them a USB recovery or another break' : ''}.`);
    if (bare) list.push('This recording has times and sizes, but no bytes. So nothing can be said about JTAG.');
    if (unknown) list.push(`${unknown === 1 ? 'One record has a kind' : `${unknown} records have kinds`} that ESP Debug Lab does not know. The file has format version ${version}.`);
    return list;
  }

  // The recording that the page draws. Its times are microseconds since the first record.
  EspCapture.decode = (file, name, Traffic, tell) => {
    const { events, sessions, chains } = file;
    const known = [...events, ...sessions, ...chains].map((one) => one.start).filter((one) => one !== null);
    const zero = known.reduce((least, one) => (one < least ? one : least), known[0] ?? 0n);
    const since = (one) => Number(one - zero) / 1000;
    let last = 0;
    let number = 0;
    const entries = events.map(({ start, stop, ...one }) => {
      const called = start === null ? last : since(start);
      last = Math.max(last, stop === undefined ? called : since(stop));
      if (stop === undefined) return { ...one, t: called };
      return { ...one, number: ++number, called, t: since(stop) };
    });
    const { odd, ...start } = startOf(file);
    let decoded = { items: [], groups: [] };
    if (!file.bare && !odd) decoded = new Traffic(start).take(entries, tell);
    else for (const one of entries) if (one.way === 'out' || one.way === 'in') Object.assign(one, { clocks: 0, lost: odd ?? 'the file has no bytes' });
    const facts = new Map(sessions.flatMap((one) => one.values));
    // Only one divisor for the whole recording gives a speed for the whole recording.
    const divisors = new Set([...sessions.flatMap((one) => one.values).filter(([key]) => key === 'divisor').map(([, value]) => Number(value)),
      ...entries.filter((one) => one.setup?.name === 'SETDIV' && one.result === 0).map((one) => one.setup.value)].filter(Boolean));
    const speed = divisors.size === 1 ? Number(facts.get('base_speed_khz')) / [...divisors][0] : null;
    const { bare, synthetic, version, records, outcome, clock } = file;
    return { command: name, kind: 'capture', time: last, entries, items: decoded.items, groups: decoded.groups, speed: speed || null, output: [], answer: '', failed: false,
      file: { version, bare, synthetic, records, outcome, facts: [...facts], warnings: [...warnings(file), ...(odd ? [`${odd}. So nothing is decoded.`] : [])],
        written: clock ? Number((clock.utc - (clock.start - zero)) / 1000000n) : null,
        chain: chains.length ? { state: states[chains.at(-1).state] ?? 'unknown', t: since(chains.at(-1).start), taps: chains.at(-1).taps } : null } };
  };
  Object.assign(EspCapture, { results, resultOf: (code) => results[code] ?? `Error ${code}` });
}
if (typeof module !== 'undefined') module.exports = EspCapture;
