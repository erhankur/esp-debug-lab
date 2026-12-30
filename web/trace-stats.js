// Counts the instructions of a hardware trace by PC, by function and by kind. The counts of the
// whole trace come from `esp-riscv-trace stats`, which newer versions have. The instructions the
// page shows are counted here too, so that every trace and every saved session has some.
// Names come from an ELF file or a session file, so they are always written as text.
'use strict';
const TraceStats = {};
{
  const { share, whole } = typeof Profile === 'undefined' ? require('./profile.js') : Profile;
  const unknown = 'Unknown';
  const kinds = ['load', 'store', 'branch', 'jump', 'alu', 'muldiv', 'float', 'atomic', 'csr', 'system', 'unknown'];
  const kindNames = { load: 'Load', store: 'Store', branch: 'Branch', jump: 'Jump, call, return', alu: 'Arithmetic and logic', muldiv: 'Multiply and divide', float: 'Floating point', atomic: 'Atomic', csr: 'CSR', system: 'System', unknown: 'Not known' };

  // `0x40800dbe  name()  file.c:12  [frame seg=0 off=1 idx=2]  # branch=taken`. The function is padded
  // to a column, and the place, the frame and the note at the end can each be missing.
  const row = /^(0x[0-9a-fA-F]{1,8}) {2}(.*)$/;
  const tail = /\s+# (?:branch=(taken|not_taken)|(?:jump|uninferable|trap) next=\S+)\s*$/;
  const frame = /\s+\[frames? [^\]]*\]\s*$/;
  const named = /^(.*?)\(\)(?:\s{2,}(\S.*?))?\s*$/;
  const named0 = (name) => (name === '?' || name === '' || /^<0x[0-9a-f]+:unresolved>$/.test(name) ? unknown : name);
  const field = (text, key) => {
    const found = new RegExp(`(?:^|\\s)${key}=(\\S+)`).exec(text);
    return found ? found[1] : null;
  };
  const number = (text) => (text !== null && /^\d+$/.test(text) ? Number(text) : null);
  const byHits = (a, b) => b.hits - a.hits || a.pc - b.pc;
  const byName = (a, b) => b.hits - a.hits || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

  function functionsOf(rows) {
    const all = new Map();
    for (const { function: name, hits } of rows) all.set(name, (all.get(name) ?? 0) + hits);
    return [...all].map(([name, hits]) => ({ name, hits })).sort(byName);
  }

  // The instructions that `esp-riscv-trace decode` wrote, one window per core. Each ends where the
  // trace ended or the app faulted, and the earlier ones are only counted by the decoder.
  TraceStats.analyze = (code) => {
    if (typeof code !== 'string' || code.trim() === '') return { windows: [], problem: 'No trace captured yet.' };
    const lines = code.split('\n');
    const windows = [];
    let core = null;
    let at = null;
    for (const [index, raw] of lines.entries()) {
      const text = raw.replace(/\r$/, '');
      if (/^# core\s/.test(text)) {
        core = number(/^# core\s+(\S+)/.exec(text)[1]);
        continue;
      }
      if (/^# window\b/.test(text)) {
        const declared = number(field(text, 'instructions'));
        at = { number: windows.length + 1, core, declared, omitted: number(field(text, 'omitted')), endsAt: field(text, 'ends_at'), captured: null, total: 0, gaps: 0, warnings: 0, malformed: 0, places: new Map() };
        windows.push(at);
        core = null;
        continue;
      }
      if (!at) continue;
      if (/^# summary\b/.test(text)) at.captured = number(field(text, 'instructions'));
      else if (/^--- gap\b/.test(text)) at.gaps += 1;
      else if (/^--- warning\b/.test(text)) at.warnings += 1;
      const found = row.exec(text);
      if (!found) continue;
      let rest = found[2];
      const outcome = tail.exec(rest);
      if (outcome) rest = rest.slice(0, outcome.index);
      rest = rest.replace(frame, '');
      const parts = named.exec(rest);
      if (!parts) {
        at.malformed += 1;
        continue;
      }
      const pc = Number.parseInt(found[1], 16);
      const place = at.places.get(pc) ?? { pc, function: named0(parts[1].trim()), source: parts[2] ?? null, hits: 0, taken: 0, notTaken: 0, at: index };
      place.hits += 1;
      place.at = index;
      if (outcome?.[1] === 'taken') place.taken += 1;
      else if (outcome?.[1] === 'not_taken') place.notTaken += 1;
      at.places.set(pc, place);
      at.total += 1;
    }
    for (const one of windows) {
      one.rows = [...one.places.values()].sort(byHits);
      delete one.places;
      one.functions = functionsOf(one.rows);
      one.partial = one.declared !== null && one.declared !== one.total;
    }
    const usable = windows.filter((one) => one.total > 0);
    if (windows.length === 0) return { windows: [], problem: 'esp-riscv-trace did not write instructions here. Instructions shows what it said.' };
    if (usable.length === 0) return { windows: [], problem: 'The trace holds no instructions.' };
    return { windows: usable, problem: null };
  };

  // What `esp-riscv-trace stats --json` counted over the whole trace, one table per core.
  // `code` gives each PC the line where it ran last among the instructions the page shows.
  TraceStats.whole = (stats, code) => {
    const tables = Array.isArray(stats?.tables) ? stats.tables.filter((one) => Array.isArray(one?.pcs) && one.instructions > 0) : [];
    if (tables.length === 0) return null;
    const shown = TraceStats.analyze(code).windows;
    return tables.map((table) => {
      const core = table.cores?.length === 1 ? table.cores[0] : null;
      // A window that names no core can only be matched if it is the only one.
      const near = shown.find((one) => one.core !== null && one.core === core) ?? (shown.length === 1 ? shown[0] : null);
      const last = new Map((near?.rows ?? []).map((one) => [one.pc, one.at]));
      const rows = table.pcs.map((one) => {
        const pc = Number.parseInt(one.pc, 16);
        return {
          pc, function: named0(String(one.function)), source: one.file ? `${one.file}${one.line ? `:${one.line}` : ''}` : null,
          mnemonic: String(one.mnemonic), kind: String(one.kind), hits: one.count, taken: one.taken, notTaken: one.not_taken, at: last.get(pc) ?? null,
        };
      }).sort(byHits);
      return {
        core, cores: table.cores ?? [], total: table.instructions, distinct: table.distinct_pcs ?? rows.length, rows,
        // A session that was saved before the functions were counted apart has only those of its PCs.
        functions: functionsOf(table.functions?.map((one) => ({ function: named0(String(one.function)), hits: one.count })) ?? rows),
        branches: { taken: table.branches?.taken ?? 0, notTaken: table.branches?.not_taken ?? 0 },
        kinds: kinds.filter((one) => table.kinds?.[one] > 0).map((one) => ({ name: kindNames[one], hits: table.kinds[one] })).sort(byName),
        mnemonics: (table.mnemonics ?? []).map((one) => ({ name: String(one.mnemonic), hits: one.count })).sort(byName),
      };
    });
  };

  const make = (kind, text = '', name = '') => Object.assign(document.createElement(kind), { textContent: text, className: name });
  const percent = (taken, notTaken) => (taken + notTaken > 0 ? `${Math.round(100 * taken / (taken + notTaken))}%` : '–');
  const count = (number0, word) => `${whole(number0)} ${word}${number0 === 1 ? '' : 's'}`;
  const ends = { end_of_trace: 'the end of the trace', fault: 'a fault' };

  function choices(label, list, chosen, choose) {
    const set = make('div', '', 'set');
    set.setAttribute('role', 'group');
    set.setAttribute('aria-label', label);
    for (const [value, text] of list) {
      const button = make('button', text);
      button.type = 'button';
      button.dataset.stats = value;
      button.setAttribute('aria-pressed', value === chosen);
      button.addEventListener('click', () => choose(value));
      set.append(button);
    }
    return set;
  }

  function table(heads, rows, cells) {
    const wrap = make('div', '', 'stats-table');
    const one = make('table', '', 'hot stats');
    const head = one.createTHead().insertRow();
    for (const [text, kind] of heads) head.append(make('th', text, kind ?? ''));
    const body = one.createTBody();
    for (const item of rows) {
      const tr = body.insertRow();
      for (const cell of cells(item)) tr.append(cell);
    }
    wrap.append(one);
    return wrap;
  }

  function pcCell(item, open) {
    const td = make('td');
    const hex = `0x${item.pc.toString(16).padStart(8, '0')}`;
    if (item.at === null || item.at === undefined) {
      td.append(Object.assign(make('span', hex), { title: 'Not among the instructions the page shows' }));
      return td;
    }
    const button = make('button', hex, 'pc');
    button.type = 'button';
    button.title = 'Show where it ran last in Instructions';
    button.addEventListener('click', () => open(item.at));
    td.append(button);
    return td;
  }

  function byPc(section, open, withKind) {
    const heads = [['PC'], ...(withKind ? [['Instruction']] : []), ['Function'], ['Source'], ['Hits', 'number'], ['Share', 'number'], ['Taken', 'number'], ['Not taken', 'number'], ['Taken %', 'number']];
    return table(heads, section.rows, (item) => [
      pcCell(item, open), ...(withKind ? [Object.assign(make('td', item.mnemonic), { title: kindNames[item.kind] ?? item.kind })] : []),
      make('td', item.function), Object.assign(make('td', item.source ? item.source.split('/').at(-1) : 'not known'), { className: 'source', title: item.source ?? '' }),
      make('td', whole(item.hits), 'number'), make('td', share(item.hits, section.total), 'number'),
      make('td', item.taken + item.notTaken ? whole(item.taken) : '–', 'number'), make('td', item.taken + item.notTaken ? whole(item.notTaken) : '–', 'number'),
      make('td', percent(item.taken, item.notTaken), 'number'),
    ]);
  }

  const named1 = (first, list, total) => table([[first], ['Hits', 'number'], ['Share', 'number']], list, (item) => [make('td', item.name), make('td', whole(item.hits), 'number'), make('td', share(item.hits, total), 'number')]);

  function sum(section, scope, group) {
    const name = section.core !== null && section.core !== undefined ? `Core ${section.core}` : section.cores?.length > 1 ? `Cores ${section.cores.join(', ')}` : scope === 'window' ? `Window ${section.number}` : 'All cores';
    const taken = scope === 'window' ? section.rows.reduce((all, one) => all + one.taken, 0) : section.branches.taken;
    const notTaken = scope === 'window' ? section.rows.reduce((all, one) => all + one.notTaken, 0) : section.branches.notTaken;
    const parts = [`${name}: ${count(section.total, 'instruction')} at ${count(scope === 'window' ? section.rows.length : section.distinct, 'PC')}`];
    if (scope === 'window') parts[0] += `, up to ${ends[section.endsAt] ?? 'where the trace stopped'}`;
    else parts[0] += ', the whole captured trace';
    parts.push(taken + notTaken ? `${count(taken + notTaken, 'branch outcome')}, ${percent(taken, notTaken)} taken` : 'no branch outcomes');
    const said = [`${parts.join('. ')}.`];
    const warn = [];
    if (scope === 'window') {
      if (section.omitted) said.push(`${count(section.omitted, 'earlier instruction')} of the trace are not counted here.`);
      if (section.partial) warn.push(`The window should have ${count(section.declared, 'instruction')}, but ${whole(section.total)} could be read.`);
      if (section.gaps) warn.push(`${count(section.gaps, 'gap marker')}. The trace lost instructions there, maybe more than one each.`);
      if (section.warnings) warn.push(`${count(section.warnings, 'decoder warning')}. Instructions shows them.`);
      if (section.malformed) warn.push(`${count(section.malformed, 'line')} could not be read as an instruction.`);
    } else if (group === 'pc' && section.rows.length < section.distinct) said.push(`The ${count(section.rows.length, 'PC')} with the most instructions are listed.`);
    return { said, warn };
  }

  // `model` has the counts of the shown instructions, and those of the whole trace if there are any.
  // `open` gets the line in Instructions where a PC ran last.
  TraceStats.draw = (place, model, { scope, group, choose, open }) => {
    const sections = scope === 'whole' ? model.whole : model.window.windows;
    const head = make('div', '', 'bar stats-views');
    if (model.whole && model.window.windows.length) head.append(choices('Which instructions', [['whole', 'Whole trace'], ['window', 'Last instructions']], scope, (value) => choose(value, group)));
    head.append(choices('Count by', [['pc', 'By PC'], ['function', 'By function'], ...(scope === 'whole' ? [['kind', 'By instruction']] : [])], group, (value) => choose(scope, value)));
    const all = [head];
    if (!sections?.length) {
      all.push(make('p', model.window.problem ?? 'The trace holds no instructions.', 'stats-said'));
      return place.replaceChildren(...all);
    }
    all.push(make('p', scope === 'whole'
      ? 'All decoded instructions, including those of the trace stop. Instructions lost in gaps are not counted.'
      : 'Only the last instructions before the trace stopped, not a whole run. A branch counts when the trace says which way it went.', 'stats-about'));
    for (const section of sections) {
      const { said, warn } = sum(section, scope, group);
      const box = make('section', '', 'stats-part');
      box.append(make('p', said.join(' '), 'stats-said'));
      if (warn.length) {
        const list = make('ul', '', 'stats-warn');
        for (const one of warn) list.append(make('li', one));
        box.append(list);
      }
      if (group === 'function') box.append(named1('Function', section.functions, section.total));
      else if (group === 'kind' && scope === 'whole') box.append(named1('Kind', section.kinds, section.total), named1('Instruction', section.mnemonics, section.total));
      else box.append(byPc(section, open, scope === 'whole'));
      all.push(box);
    }
    place.replaceChildren(...all);
  };

  TraceStats.build = ({ code, stats } = {}) => ({ window: TraceStats.analyze(code), whole: stats ? TraceStats.whole(stats, code) : null });
}
if (typeof module !== 'undefined') module.exports = TraceStats;
