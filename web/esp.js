// The ESP debug page. It sends one command at a time to Espressif's OpenOCD and draws the
// transfers that the server recorded and decoded. It also opens a recording that OpenOCD wrote
// into a file. Every bar and every line leads to its bytes.
'use strict';
{
  const $ = (id) => document.getElementById(id);
  const { escape, hex, paint, bits, fields } = DebugWords;
  const count = (value, one, many = `${one}s`) => `${value.toLocaleString('en-US')} ${value === 1 ? one : many}`;
  const exact = (time) => `${time.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 3 })} µs`;
  const span = (time) => (time >= 1000 ? `${(time / 1000).toFixed(1)} ms` : `${Math.round(time)} µs`);
  const percent = (share) => (share > 0 && share < 0.01 ? 'under 1%' : `${Math.round(share * 100)}%`);
  const about = new Map(Object.values(espCommands).flat());
  const reasons = {
    watchdogs: 'OpenOCD\'s script for this chip writes these registers after every halt. A step ends with a halt, so it does this again and again.',
    control: 'OpenOCD requests a state change of the hart and verifies it through dmstatus. While it connects, it also examines the debug module and the features of the hart.',
    registers: 'OpenOCD reads or writes a register of the halted hart with an abstract command.',
    triggers: 'OpenOCD looks at the hardware breakpoints, or sets them.',
    memory: 'OpenOCD reaches memory through a small program that the halted hart runs, or through the system bus.',
    other: 'This access has no simple name here.',
    program: 'OpenOCD runs a small program on the halted hart.',
    lost: 'ESP Debug Lab does not know where the TAPs were, so it does not guess.',
  };

  let session = null;
  let last = null; // The chip of this session or of the one before, and the ELF file for it.
  let state = null; // What OpenOCD last said about the chip.
  let done = []; // Every recording, also those of an earlier session, so that both can be compared.
  let shown = null; // The recording that is drawn, and beside which other one.
  let second = null;
  let others = []; // The recordings that can be drawn beside it.
  let aside = null; // What the page had before a saved session took its place.
  let field = null; // A core dump or a crash log that came as a file, as { bytes, panic }. `panic` is null for a core dump.
  let chosen = null; // One group, access or transfer.
  let busy = false;
  let seen = null; // The registers and the code at the last halt.
  let level = 2; // The debug level of OpenOCD.
  let before = null; // The registers at the halt before.
  const noPoints = { list: [], watched: 0, triggers: null };
  let points = noPoints; // The breakpoints that OpenOCD has.
  let yours = new Set(); // Those that a command of this page set. ESP-IDF sets one where an app crashed.
  let tracing = false; // Whether OpenOCD has started a hardware trace.
  let fits; // Whether the ELF file is that of the app on the chip. It is null as long as nobody can say, and undefined without a file.

  // Nothing is sent to a host on the internet, not even to find out that it cannot answer.
  const local = ['127.0.0.1', 'localhost'].includes(location.hostname);
  async function ask(name, value, path = '') {
    let response;
    let answer;
    try {
      if (!local) throw new Error();
      response = await LabKey.post(`/api/esp/${name}${path}`, value instanceof Uint8Array ? value : JSON.stringify(value));
      // A host that only has the files of the page, such as github.io, answers with a page of its own.
      answer = await response.json();
    } catch {
      throw new Error('This needs the server of ESP Debug Lab on this computer. Start it with node server/server.js and open the link that it prints.');
    }
    // Without a session, report() explains the errors, and the console of the next one is free of them.
    if (!response.ok && !$('session').hidden) terminal.log(answer.log ?? []);
    if (!response.ok) throw Object.assign(new Error(answer.error), { over: response.status === 410, log: answer.log });
    return answer;
  }

  function report(error) {
    // On the start page it stands under the button that failed, and with a log at the end of the page.
    ($('start').hidden || error?.log ? $('start') : $('find-note')).after($('problem'));
    $('problem').textContent = error?.message ?? '';
    $('problem').hidden = !error;
    if (error && !$('start').hidden) $('problem').scrollIntoView({ block: 'nearest' });
    // Without a session there is no console that could show why OpenOCD ended.
    ExplainView.clear($('reasons'));
    if (error?.log && $('session').hidden) ExplainView.fill($('reasons'), error.log).then(() => $('problem').scrollIntoView());
    if (error?.over) stop();
  }

  function drawButtons() {
    for (const button of document.querySelectorAll('[data-do]')) {
      const name = button.dataset.do;
      button.disabled = busy || !session || (name === 'halt' && !state?.running) || (/^(step|resume)$/.test(name) && state?.running !== false);
    }
    $('find').disabled = $('keep-now').disabled = busy;
    // A restart would lose the trace that runs. The end of the session reads it.
    $('again').disabled = busy || tracing;
    $('again').title = tracing ? 'Stop the hardware trace first' : session ? 'Connects again and clears the consoles' : '';
    $('crash-now').disabled = $('uart-crash').disabled = busy || !session;
    $('again').textContent = session ? 'Restart session' : 'Start session';
    if (last) $('close').textContent = session ? (state?.name === 'halted' ? 'End and resume' : 'End session') : 'Main menu';
    $('elf').hidden = !session && !field;
    $('fit').hidden = !session || fits === undefined;
    for (const id of ['fill', 'line']) $(id).disabled = !session;
    for (const one of $('level').querySelectorAll('button')) one.disabled = busy || !session;
    drawPoints();
    // Start and Stop belong to a trace of OpenOCD. Read takes the one that an app started itself.
    $('trace-start').disabled = $('trace-read').disabled = $('trace-profile').disabled = busy || !session || tracing || Boolean(watched?.on);
    $('trace-stop').disabled = busy || !session || !tracing;
    $('trace-on').textContent = session && tracing ? 'on' : '';
    for (const one of $('register').elements) one.disabled = busy || !halted();
    // Many chips give their memory over the system bus while they run. OpenOCD says so if not.
    for (const form of ['read', 'write']) for (const one of $(form).elements) one.disabled = busy || !session;
    $('cache-start').disabled = busy || !session || Boolean(counted?.on || watched?.on);
    $('cache-stop').disabled = busy || !session || !counted?.on;
    for (const one of [$('spots-find'), ...$('spots-one').elements]) one.disabled = busy || !session || tracing || Boolean(watched?.on);
    for (const one of $('live-form').elements) one.disabled = busy || !session || tracing || Boolean(counted?.on || watched?.on);
    $('live-stop').disabled = busy || !session || !watched?.on;
    for (const one of $('changes-form').elements) one.disabled = busy || !session || tracing || Boolean(counted?.on || watched?.on);
    $('changes-stop').disabled = !following;
    $('heap-read').disabled = busy || !halted();
    for (const button of document.querySelectorAll('.boards button, [data-example]')) button.disabled = busy;
    const [kind, words] = document.body.dataset.file ? ['', { recording: 'Recording', session: 'Saved session', log: 'Log', 'core dump': field?.panic ? 'Crash log' : 'Core dump' }[document.body.dataset.file]] : !state ? ['', last ? 'Session ended' : ''] : state.running ? ['running', 'Running'] : state.name === 'halted' ? ['stop', state.core === null || state.core === undefined ? 'Halted' : `Halted, core ${state.core}`] : ['waiting', String(state.name).replace(/^./, (first) => first.toUpperCase())];
    $('status').className = kind;
    $('status').textContent = words;
    $('status').title = kind === 'stop' ? `Halted at ${hex(state.pc)}` : '';
  }

  async function during(work) {
    if (busy) return;
    busy = true;
    document.body.dataset.busy = '';
    drawButtons();
    report(null);
    try {
      await work();
    } catch (error) {
      report(error);
    } finally {
      busy = false;
      delete document.body.dataset.busy;
      drawButtons();
    }
  }

  // A label, the code in a box, and the words, as in every sentence about a command.
  const headline = (label, mark, [code, words]) => `<b class="label">${label}</b> ${code === null ? '' : `<code class="chip ${mark}">${escape(code)}</code> `}<span class="says${code === null ? ' alone' : ''}">${words}</span>`;
  const coded = (text) => escape(text).replace(/\b0x[0-9a-f]+/g, '<code>$&</code>');

  const place = () => {
    if (!state || state.running || state.pc === null) return '';
    const { where } = seen ?? {};
    const line = where?.code?.findLast((one) => one.address <= state.pc && one.file);
    return `${hex(state.pc)}${where?.name && fits !== false && where.same !== false ? `, in ${where.name}${line ? `, ${line.file.split('/').at(-1)} line ${line.line}` : ''}` : ''}`;
  };

  // Commands

  // Gives the recording, or null if the command did not go out.
  const operate = async (command) => {
    let answer = null;
    await during(async () => { answer = await carryOut(command); });
    return answer;
  };

  async function carryOut(command) {
    asked = null;
    return take(await ask('command', { id: session.id, command }));
  }

  // Shows what a command did, and what the chip is like after it.
  async function take(answer) {
    const old = state;
    const { command } = answer;
    tracing = answer.tracing;
    level = answer.debugLevel;
    showLevel();
    terminal.log(answer.log);
    state = answer.state;
    if (/^bp\b/.test(command)) for (const { address } of answer.points.list) if (!points.list.some((one) => one.address === address)) yours.add(address);
    points = answer.points;
    if (answer.fits !== undefined) drawFit(answer.fits);
    if (answer.registers) drawNames(answer.registers);
    await add(answer);
    if (memory && !answer.failed && /^(step|resume|reset|halt)\b/.test(command)) {
      memory.stale = true;
      drawMemory();
    }
    // What the page shows about a halted chip is read after the command and is no part of it.
    // Another core has registers of its own, so nothing is compared with them.
    if ((/^targets \S/.test(command) && !answer.failed) || (old && old.core !== state.core)) seen = before = null;
    const looks = /^((flash )?md[bhw]|reg( \w+( force)?)?$|read_memory|targets|poll|adapter|mw[bhw]|write_memory|r?bp|r?wp|debug_level|scan_chain|version|help|usage)\b/.test(command);
    let trouble = null;
    if (!state.running && (!looks || !seen)) await inspect().catch((error) => { trouble = error; });
    if (state.running) forget();
    drawChip();
    tell(answer, old);
    if (trouble) report(trouble);
    return answer;
  }

  // What the last halt showed is compared with the next one.
  function forget() {
    before = seen ?? before;
    seen = null;
  }

  // The app ran, so what was read before is old.
  function age() {
    forget();
    if (!memory) return;
    memory.stale = true;
    drawMemory();
  }

  // What was seen before belongs to another pc, so it goes even if the new look fails.
  async function inspect() {
    forget();
    const answer = await ask('inspect', { id: session.id });
    if (state && answer.state.core !== state.core) before = null;
    state = answer.state;
    if (state.running) return;
    points = answer.points;
    seen = answer;
    if (fits !== undefined) drawFit(answer.fits);
  }

  async function add(recording) {
    recording.from = session?.version;
    await complete(recording);
    done.push(recording);
    if (recording.kind !== 'capture') {
      terminal.add(recording);
      uart.redraw();
    }
    // A recording from a file can be large, so only the last four stay.
    const captures = done.filter((one) => one.kind === 'capture');
    const old = captures.length > 4 ? captures[0] : done.length > 60 ? done[0] : null;
    if (old) {
      done.splice(done.indexOf(old), 1);
      terminal.forget(old);
      if (second === old) second = null;
    }
    show(recording);
  }

  // Works out everything that the page draws of a recording.
  async function complete(recording) {
    if (local) await ProgramBuffer.learn(recording.items);
    nameRuns(recording);
    if (!recording.sum) EspTime.prepare(recording);
    prepare(recording);
  }

  // A step that runs the program buffer says which instruction comes first there.
  function nameRuns({ groups, items }) {
    for (const group of groups) {
      if (!group.text.endsWith('run the program buffer')) continue;
      const run = group.items.map((index) => items[index]).find((one) => one.register === 'command' && one.program);
      const brief = run && ProgramBuffer.brief(run.program);
      if (brief) group.text += `: ${brief}`;
    }
  }

  // What is drawn again and again gets sorted out once.
  function prepare(recording) {
    const { stretches, entries, tree } = recording;
    const joined = (key) => {
      const result = [];
      for (const one of stretches) {
        const last = result.at(-1);
        if (last && last[key] === one[key] && last.pause === (one.cause === 'pause')) last.to = one.to;
        else result.push({ ...one, pause: one.cause === 'pause' });
      }
      return result;
    };
    const calls = stretches.filter((one) => one.entry !== null);
    const back = ({ entry }) => entries[entry].way === 'in' || entries[entry].kind === 'Control IN';
    recording.bars = {
      cause: joined('cause'), group: joined('group').filter((one) => one.group !== null && !one.pause), part: joined('part').filter((one) => one.part >= 0 && !one.pause),
      out: calls.filter((one) => !back(one)), in: calls.filter(back),
    };
    recording.stretchOf = new Map(calls.map((one) => [one.entry, one]));
    recording.flags = entries.map((one, index) => ({ ...one, index })).filter((one) => one.way === 'mark' || one.way === 'break');
    recording.wrong = entries.map((_, index) => index).filter((index) => EspTree.wrong(entries[index]));
    recording.trouble = new Map(); // How many transfers of a step went wrong.
    for (const index of recording.wrong) {
      const part = tree.owner[index];
      if (part >= 0 && !EspTree.resumed(entries, index)) recording.trouble.set(tree.bundles[part].group, (recording.trouble.get(tree.bundles[part].group) ?? 0) + 1);
    }
    recording.failures = Failures.find(recording);
  }

  function tell(recording, old) {
    const { command, failed } = recording;
    const same = command === 'step' && !old.running && old.pc === state.pc;
    const note = same ? 'The pc is the same as before. That happens if the instruction jumps to itself, or if it is an ebreak, which halts the chip again.' : '';
    $('happened').innerHTML = headline('Last command', failed ? 'just failed' : 'just', [command, failed ? '<b class="failed">Failed</b>' : escape(note)]);
    if (shown === recording) summarize(recording); // Another one can be chosen by now.
  }

  // The time of the chosen command, or why it failed.
  function summarize(recording) {
    const { command, failed, output = [], failures } = recording;
    const wrong = output.find((one) => one.level === 'Error') ?? output[0];
    const said = failures.first === null && wrong ? `${escape(wrong.text.replace(/([^.!?])\s*$/, '$1.'))} ` : '';
    $('next').innerHTML = failed ? headline('Why', '', [command, `${said}${reason(recording)}`]) : headline('Command timing', '', [command, escape(verdict(recording))]);
  }

  // Where to look after a failure.
  function reason({ failures, groups, entries, wrong, sum }) {
    const { steps, first } = failures;
    if (first !== null) return `<button class="to-step" data-step="${first}">${escape(groups[first].text)}</button> ${escape(steps.get(first).why)}`;
    if (entries.length === 0) return 'Nothing was sent to the chip. OpenOCD refused this by itself.';
    const failed = wrong.filter((index) => !EspTree.resumed(entries, index)).length;
    if (failed) return `${count(failed, 'USB transfer')} failed. The USB cable or the adapter did not carry ${failed === 1 ? 'it' : 'them'}.`;
    if (sum.lost) return `${count(sum.lost, 'transfer')} could not be decoded, so ESP Debug Lab cannot say whether every step worked. Look at what OpenOCD printed.`;
    if (steps.size === 0) return 'Every step on the cable worked, so the chip did not refuse anything. Look at what OpenOCD printed.';
    return `${count(steps.size, 'step')} failed, but other steps followed. Look at what OpenOCD printed.`;
  }
  $('next').addEventListener('click', (event) => {
    const step = event.target.closest('[data-step]')?.dataset.step;
    if (step === undefined) return;
    choose({ group: Number(step) });
  });

  function verdict({ kind, sum, entries }) {
    if (kind === 'capture' && sum.causes.length === 0) return 'This recording has no transfer with a time.';
    if (entries.length === 0) return `${span(sum.time)}, and nothing crossed the cable. OpenOCD answered from what it remembers.`;
    const [first] = sum.causes;
    return `${span(sum.time)} in total. ${EspTime.causes[first.name]} ${span(first.time)} (${percent(first.share)})${first.trips ? `, ${first.trips.toLocaleString('en-US')} of ${count(sum.trips, 'round trip')}` : ''}.`;
  }

  // History, and which recording is drawn

  // A session shows what the chip did, and an opened file stands for itself.
  const visible = () => done.filter((one) => (one.kind === 'capture') === (document.body.dataset.file === 'recording'));

  // The chosen recording stays in sight, also when the tab leaves less room for the list.
  function showPressed() {
    const pressed = $('history').querySelector('[aria-pressed=true]');
    if (!pressed) return;
    const [list, one] = [$('history'), pressed].map((each) => each.getBoundingClientRect());
    if (one.right > list.right) $('history').scrollLeft += one.right - list.right;
    else if (one.left < list.left) $('history').scrollLeft -= list.left - one.left;
  }
  function drawHistory() {
    const every = visible();
    $('history').innerHTML = every.map((one, index) => `<button data-show="${done.indexOf(one)}" aria-pressed="${one === shown}">${index + 1}. ${escape(one.command)} <small>${span(one.time)}${one.kind === 'details' ? ', debug log' : ''}</small></button>`).join('');
    showPressed();
    // Recordings with OpenOCD's log are slower, and those from a file have other times. So
    // only recordings of one kind are compared.
    // Beside a saved session, those of the page can be chosen too.
    others = [...every, ...(aside?.recordings ?? [])].filter((one) => one !== shown && one.kind === shown?.kind && one.level === shown.level);
    $('compare').innerHTML = `<option value="">Compare with…</option>${others.map((one, index) => `<option value="${index}"${one === second ? ' selected' : ''}>${escape(titleOf(one))}, ${span(one.time)}</option>`).join('')}`;
    $('compare').disabled = others.length === 0;
  }
  const titleOf = (one) => {
    const [list, before] = done.includes(one) ? [visible(), ''] : [aside.recordings.filter(({ kind }) => kind !== 'capture'), 'Live '];
    return `${before}${list.indexOf(one) + 1}. ${one.command}`;
  };

  function show(recording) {
    shown = recording;
    if (second === recording || second?.kind !== recording.kind || second.level !== recording.level) second = null;
    chosen = null;
    opened = none();
    lanes.all();
    drawHistory();
    layRows();
    $('tree').scrollTop = 0;
    drawCost();
    drawBeside();
    terminal.mark(recording);
    drawDetail();
    if (recording.kind === 'capture') introduce(recording);
  }

  function introduce(recording) {
    const { file, command } = recording;
    $('name').textContent = command;
    document.title = `${command}, recorded`;
    $('happened').innerHTML = headline('Recording', '', [null, `A USB/JTAG recording of OpenOCD.${file.synthetic ? ' It was generated, and no chip was involved.' : ''}${file.warnings.length ? ` <b class="failed">Not complete</b> ${escape(file.warnings[0])}` : ''}`]);
    const { steps, first } = recording.failures;
    $('next').innerHTML = first !== null ? headline('Look here', '', [null, reason(recording)])
      : headline('Timing', '', [null, `${escape(verdict(recording))}${steps.size ? ` ${count(steps.size, 'step')} failed, but other steps followed.` : ''}`]);
    drawButtons();
  }

  // The timeline. Its rows share one axis, from what a step was for down to the USB calls.

  const words = {
    out: { capture: 'A call that sends', live: 'Preparing and sending' },
    in: { capture: 'A call that reads', live: 'Response wait time' },
  };
  // A bar has little room, and its colour already says what kind of access it is.
  const short = (text) => text.replace(/^(read|write) (memory|register) /, '');
  const { nameOf } = Scans;
  const partName = ({ items }, part) => `${nameOf(items[part.items[0]])}${part.items.length > 1 ? ` and ${part.items.length - 1} more` : ''}`;

  function picture(recording) {
    const { groups, bars, entries, tree, flags } = recording;
    const main = recording === shown;
    const kind = recording.kind === 'capture' ? 'capture' : 'live';
    const call = (words, type) => (one) => [entries[one.entry].kind ? `${entries[one.entry].kind} #${entries[one.entry].number}` : words[kind], `data-entry="${one.entry}"`, `${type(one)} ${one.cause}`];
    const looks = {
      cause: (one) => [EspTime.causes[one.cause], '', `cause ${one.cause}`],
      group: (one) => [groups[one.group].text, `data-group="${one.group}"`, `group ${groups[one.group].cause}`, short(groups[one.group].text)],
      part: (one) => [partName(recording, tree.bundles[one.part]), `data-item="${tree.bundles[one.part].items[0]}"`, `group ${one.cause}`, short(partName(recording, tree.bundles[one.part]))],
      out: call(words.out, (one) => (one.kind === 'pause' ? 'pause' : 'call')),
      in: call(words.in, () => 'call'),
    };
    // A failure and the chosen place stay visible however narrow they are.
    const extra = (key) => {
      const result = [];
      const { first } = recording.failures;
      if (key === 'group' && first !== null) for (const one of bars.group.filter(({ group }) => group === first)) result.push({ from: one.from, to: one.to, type: 'wrong-call', data: main ? `data-group="${first}"` : '', tip: `${groups[first].text}, primary suspect` });
      if (key === 'out' || key === 'in') {
        for (const index of recording.wrong) {
          const one = recording.stretchOf.get(index);
          if (one && (entries[index].way === 'in') === (key === 'in')) result.push({ from: one.from, to: one.to, type: 'wrong-call', data: main ? `data-entry="${index}"` : '', tip: `${key === 'in' ? 'A read' : 'A send'} that went wrong` });
        }
      }
      if (main && chosen) for (const [from, to, strong] of marked(key)) result.push({ from, to, type: strong ? 'chosen' : 'related' });
      return result;
    };
    const rows = [['cause', 'Category', 21], ['group', 'Operations', 21], ['part', 'JTAG', 21], ['out', 'USB OUT', 14], ['in', 'USB IN', 14]].map(([key, name, height]) => ({ name, height, bars: bars[key], look: looks[key], extra: extra(key) }));
    if (shown.flags.length > 0 || second?.flags.length > 0) rows.unshift({ name: 'Marks', height: 20, flags, look: (one) => [one.text, `data-entry="${one.index}"`, one.way, chosen?.entry === one.index] });
    return { rows, caption: `${titleOf(recording)}, ${span(recording.time)}${recording.kind === 'details' ? ', slowed down by OpenOCD\'s log' : ''}` };
  }

  const lanes = Lanes.create($('lanes'), {
    pictures: () => [shown, second].filter(Boolean).map(picture),
    length: () => Math.max(shown?.time ?? 1, second?.time ?? 0),
    label: () => verdict(shown),
    tick: (at, step, most) => (most < 1000 ? `${Math.round(at)} µs` : `${(at / 1000).toFixed(Math.max(0, 3 - Math.floor(Math.log10(step) + 1e-9)))} ms`),
    span,
    chosen: () => (chosen ? extent(chosen) : null),
    choose: ({ group, item, entry }) => choose(group ? { group: Number(group) } : item ? { item: Number(item) } : { entry: Number(entry) }),
    step(move) {
      if (shown.entries.length === 0) return;
      const start = chosen?.item !== undefined ? shown.items[chosen.item].from : chosen?.group !== undefined ? shown.groups[chosen.group].from : null;
      const at = chosen?.entry ?? (start !== null ? start - move : move > 0 ? -1 : shown.entries.length);
      choose({ entry: Math.min(shown.entries.length - 1, Math.max(0, at + move)) });
    },
  });

  // Choosing. A step, an access, a transfer and a mark are chosen the same way everywhere.

  // The transfers of an access, or of a step.
  function carriers({ item, group, entry }) {
    if (entry !== undefined) return [entry];
    const [from, to] = item !== undefined ? [shown.items[item].from, shown.items[item].back ?? shown.items[item].to] : [shown.groups[group].from, shown.groups[group].to];
    const result = [];
    for (let at = from; at <= to; ++at) if (/^(in|out)$/.test(shown.entries[at].way)) result.push(at);
    if (group !== undefined) {
      // A call that failed brought no answer, but it still belongs to the step.
      const { tree } = shown;
      const last = tree.parts[group].reduce((most, part) => Math.max(most, tree.bundles[part].last), to);
      for (let at = to + 1; at <= last; ++at) if (tree.owner[at] >= 0 && tree.bundles[tree.owner[at]].group === group) result.push(at);
    }
    return result;
  }
  const groupOf = ({ group, item, entry }) => {
    if (group !== undefined) return group;
    const part = item !== undefined ? shown.tree.bundleOf[item] : shown.tree.owner[entry];
    return part >= 0 ? shown.tree.bundles[part].group : null;
  };
  // Which accesses a transfer holds. A question lies in what is sent, an answer in what returns.
  const contents = (entry) => {
    const result = [];
    const { way, done: moved } = shown.entries[entry];
    const out = way === 'out';
    for (const [index, item] of shown.items.entries()) if (item.k !== 'fetch' && (out ? item.from <= entry && item.to >= entry : item.back === entry || (moved > 0 && item.since <= entry && item.back > entry))) result.push(index);
    return result;
  };
  function extent(what) {
    if (what.entry !== undefined && !shown.stretchOf.has(what.entry)) return [shown.entries[what.entry].t, shown.entries[what.entry].t];
    if (what.group !== undefined) {
      const mine = shown.bars.group.filter((one) => one.group === what.group);
      return mine.length ? [mine[0].from, mine.at(-1).to] : [];
    }
    const mine = carriers(what).map((one) => shown.stretchOf.get(one)).filter(Boolean);
    return mine.length ? [mine[0].from, mine.at(-1).to] : [];
  }
  // The places in one row of the timeline that belong to what is chosen, the chosen one strong.
  function marked(key) {
    if (key === 'group') {
      const group = groupOf(chosen);
      return shown.bars.group.filter((one) => one.group === group).map((one) => [one.from, one.to, chosen.group !== undefined]);
    }
    if (key === 'part') {
      if (chosen.group !== undefined) return [];
      const parts = new Set(chosen.item !== undefined ? [shown.tree.bundleOf[chosen.item]] : related.items.size ? [...related.items].map((one) => shown.tree.bundleOf[one]) : [shown.tree.owner[chosen.entry]]);
      return shown.bars.part.filter((one) => parts.has(one.part)).map((one) => [one.from, one.to, chosen.item !== undefined]);
    }
    if (key === 'cause' || chosen.group !== undefined) return [];
    return carriers(chosen).filter((one) => shown.stretchOf.has(one) && (shown.entries[one].way === 'in' || shown.entries[one].kind === 'Control IN') === (key === 'in')).map((one) => [shown.stretchOf.get(one).from, shown.stretchOf.get(one).to, chosen.entry !== undefined]);
  }

  let related = { items: new Set(), entries: new Set() };
  function choose(what, list = true) {
    chosen = what;
    logRows = 100;
    related = { items: new Set(what.entry !== undefined && shown.stretchOf.has(what.entry) ? contents(what.entry) : []), entries: new Set(what.item !== undefined ? carriers(what) : []) };
    const [from, to] = extent(what);
    if (from !== undefined) lanes.reveal(from, to);
    lanes.draw();
    drawDetail();
    // Who looks at signals or at two recordings goes on looking at them.
    if (!looking('signals') && !looking('beside')) tab('detail');
    if (list) bring();
    else drawRows();
  }

  // Timing, where the time went

  function drawCost() {
    if (!shown) return;
    const { sum } = shown;
    const other = second?.sum;
    const largest = Math.max(sum.time, other?.time ?? 0, 1);
    const rows = (key, names) => {
      const found = other ? new Map(other[key].map((one) => [one.name, one])) : new Map();
      const every = [...sum[key], ...[...found.values()].filter((one) => !sum[key].some((mine) => mine.name === one.name)).map((one) => ({ name: one.name, time: 0, trips: 0, share: 0 }))];
      return every.map((one) => {
        const then = found.get(one.name);
        return `<div class="share ${key === 'causes' ? one.name : ''}"><span>${names[one.name]}</span><span>${span(one.time)}${other ? ` <small>and ${span(then?.time ?? 0)}</small>` : ` <small>${percent(one.share)}</small>`}</span><i style="width:${(one.time / largest * 100).toFixed(2)}%"></i>${other ? `<i class="then" style="width:${((then?.time ?? 0) / largest * 100).toFixed(2)}%"></i>` : ''}</div>`;
      }).join('');
    };
    const line = (name, of) => `<span>${name}</span><b>${of(sum)}</b><span>${other ? of(other) : ''}</span>`;
    const whole = shown.kind === 'capture' ? 'recording duration' : 'command duration';
    const clocks = sum.least === null || sum.clocks === 0 ? '' : `<p class="note">Theoretical JTAG clocking time ${span(sum.least)} at ${shown.speed / 1000} MHz, ${percent(sum.least / sum.time)} of the ${whole}.</p>`;
    const versions = other && shown.kind !== 'capture' && shown.from !== second.from ? `<p class="note">The first ran on OpenOCD ${escape(shown.from)}, the second on ${escape(second.from)}.</p>` : '';
    $('cost').innerHTML = `${shown.kind === 'details' ? '<p class="slow">OpenOCD wrote its detailed log here, which makes everything much slower. Judge speed by a recording without it.</p>' : ''}
<p class="verdict">${escape(verdict(shown))}</p>${other ? `<p class="note">Full bars are ${escape(titleOf(shown))}. Empty bars are ${escape(titleOf(second))}.</p>` : ''}${versions}
${rows('causes', EspTime.causes)}
<h3>${shown.kind === 'capture' ? 'The same time, by the USB calls' : 'Host processing and response latency'}</h3>${rows('kinds', EspTime.kinds)}
<h3>USB transfer statistics</h3><div class="numbers">${line('Round trips', (one) => one.trips.toLocaleString('en-US'))}${line('Bytes to the adapter', (one) => one.sent.toLocaleString('en-US'))}${line('Bytes from the adapter', (one) => one.received.toLocaleString('en-US'))}${line('JTAG clocks', (one) => one.clocks.toLocaleString('en-US'))}${line(`${whole[0].toUpperCase()}${whole.slice(1)} per round trip`, (one) => (one.trips ? span(one.time / one.trips) : 'none'))}</div>
${clocks}
${sum.lost ? `<p class="slow">${count(sum.lost, 'transfer')} could not be decoded and ${sum.lost === 1 ? 'is' : 'are'} shown as bytes only. ${shown.kind === 'capture' ? 'A reset of the TAPs in the recording gives ESP Debug Lab its place back.' : 'Reset and halt gives ESP Debug Lab its place back.'}</p>` : ''}
<p class="note">${shown.kind === 'capture' ? 'Timing was measured on the capture host, before and after each call of OpenOCD into its USB library. They are not times on the cable or in the chip. The time between two calls counts for the later one. The file does not say which addresses are watchdogs, so writes to them are part of Memory.' : 'Timing was measured on the capture host. A transfer is noted when it has ended, so preparing and sending cannot be told apart.'}${shown.polls?.looks ? ` Before this command OpenOCD looked at the chip ${count(shown.polls.looks, 'time')} on its own, in ${count(shown.polls.trips, 'round trip')}. That is not counted here.` : ''}</p>`;
  }

  // Two recordings side by side

  const whys = {
    other: 'Both did this kind of step, but not at the same place.', result: 'The same step did not end the same way.',
    size: 'The same address was accessed with another size.',
    state: 'The hart was not in the same state after this step.', value: 'The steps are the same. Only values differ, here for the first time.',
  };

  function drawBeside() {
    // The tab stays while somebody looks at it, since a command must not change the tab.
    $('jtag-beside').hidden = !second && !looking('beside');
    if (!second) return void ($('beside').innerHTML = '<p class="note">Choose a recording under “Compare with…” to see two of them side by side.</p>');
    const { rows: all, first, cut } = Compare.runs(shown, second);
    const cell = (recording, number, left, why) => {
      if (number === null) return '<span class="none">not done</span>';
      const group = recording.groups[number];
      const text = `${escape(group.text)} <small>${resultOf(recording, group)}</small>${why === 'size' ? ` <b>${count(group.size, 'byte')}</b>` : ''}`;
      return left ? `<button data-step="${number}">${text}</button>` : `<span>${text}</span>`;
    };
    const line = ({ a, b, reason: why }, at) => `<div class="pair ${why ?? 'same'}${at === first ? ' first' : ''}">${cell(shown, a, true, why)}${cell(second, b, false, why)}</div>`;
    // Equal steps in a row are folded, so that the differences stand close together.
    let text = '';
    for (let at = 0; at < all.length;) {
      let end = at;
      while (end < all.length && all[end].reason === null) ++end;
      if (end === at) text += line(all[at], at++);
      else {
        text += `<details><summary>${count(end - at, 'equal step')}</summary>${all.slice(at, end).map((one, index) => line(one, at + index)).join('')}</details>`;
        at = end;
      }
    }
    const [mine, its] = [shown, second].map((one) => escape(titleOf(one)));
    $('beside').innerHTML = `<p class="verdict">${all.length === 0 ? 'Neither of them sent anything.' : first === null ? `The compared steps match. Duration ${span(shown.time)} on the left, ${span(second.time)} on the right${shown.time > 0 ? ` (${second.time < shown.time ? '−' : '+'}${percent(Math.abs(second.time / shown.time - 1))})` : ''}.` : `${whys[all[first].reason] ?? `Only the run on the ${all[first].a === null ? 'right' : 'left'} did this step.`} <button id="to-first">Show the first difference</button>`}</p>
${cut ? '<p class="slow">These recordings are very long and differ early, so only their beginning is compared.</p>' : ''}<div class="pair heads"><b>${mine}</b><b>${its}</b></div>${text}
<p class="note">Steps are matched by what they do and by their order, not by time. A step in grey only has another value, or asks the same thing again.</p>`;
  }
  $('beside').addEventListener('click', (event) => {
    const step = event.target.closest('[data-step]')?.dataset.step;
    if (step !== undefined) choose({ group: Number(step) });
    else if (event.target.id === 'to-first') $('beside').querySelector('.first').scrollIntoView({ block: 'center' });
  });

  // What was sent and received

  const word = (value) => (value === null || value === undefined ? 'not sampled' : `<b class="value">${hex(value)}</b>`);

  // A step that failed is only a fault if it mattered, or if the cable was the reason.
  function failureWords({ failures }, number, { short, usb }) {
    if (failures.first === number) return `<i class="failed">${short}</i> <b class="look">primary suspect</b>`;
    if (usb) return `<i class="failed">${short}</i>`;
    return `<i class="tried">${short}</i>`;
  }

  // What came of a group, in a few words.
  function resultOf(recording, group) {
    const items = group.items.map((index) => recording.items[index]);
    const failure = recording.failures.steps.get(recording.groups.indexOf(group));
    if (failure) return failureWords(recording, recording.groups.indexOf(group), failure);
    const accesses = items.filter((one) => one.k === 'access');
    if (accesses.length > 0 && accesses.every((one) => !one.answer)) return 'no answer in this recording';
    if (group.kind === 'register' && group.reads) return group.answer === undefined ? 'done' : word(recording.items[group.answer].answer?.data);
    if (group.address !== undefined && !group.store) {
      const read = items.filter((one) => one.k === 'access' && !one.write && /^(data0|sbdata0)$/.test(one.register));
      if (read.length === 1) return word(read[0].answer?.data);
      return read.length ? `${count(read.length, 'answer')}` : '<i class="ok">done</i>';
    }
    if (group.kind === 'control') {
      const status = items.findLast((one) => one.register === 'dmstatus')?.answer?.data;
      if (status === undefined || status === null) return '<i class="ok">accepted</i>';
      return `hart ${status >>> 9 & 1 ? 'halted' : status >>> 11 & 1 ? 'running' : 'unavailable'}${status >>> 19 & 1 ? ', after a reset' : ''}`;
    }
    if (group.kind === 'chain') {
      const chain = items.find((one) => one.k === 'scan' && one.bits > 64 && one.got);
      const codes = chain ? (chain.got.match(/.{32}/g) ?? []).map((one) => parseInt([...one].reverse().join(''), 2)).filter((one) => one !== 0xffffffff && one !== 0) : [];
      return codes.length ? `${count(codes.length, 'TAP')}, ${codes.map(word).join(' ')}` : 'bits';
    }
    return '<i class="ok">done</i>';
  }

  // A step opens into its accesses, and these into their transfers. A recording can
  // have hundreds of thousands of rows, so only those in sight exist in the page.

  const none = () => ({ groups: new Set(), bundles: new Set() });
  const rowHeight = 27;
  let opened = none(); // The steps, and the accesses that show their transfers.
  let rows = { kind: [], ref: [] };
  const { kinds } = EspTree;

  function layRows() {
    rows = shown ? EspTree.rows(shown, opened) : { kind: [], ref: [] };
    const words = !shown ? 'No recording yet.'
      : rows.kind.length === 0 ? 'Nothing was sent, and nothing received. OpenOCD answered from what it remembers, or it did this without the chip.' : '';
    $('rows').style.height = words ? '' : `${rows.kind.length * rowHeight}px`;
    $('rows').innerHTML = words ? `<p>${words}</p>` : '';
    $('tree').setAttribute('aria-label', shown ? `What ${shown.command} sent and received` : 'What was sent and received');
    if (!words) drawRows();
  }

  const isOpen = (what, index) => (what === kinds.group ? opened.groups : opened.bundles).has(index);
  const rowOf = ({ group, item, entry }) => {
    const wanted = group !== undefined ? [kinds.group] : item !== undefined ? [kinds.item] : [kinds.usb, kinds.entry];
    const index = group ?? item ?? entry;
    return rows.ref.findIndex((one, at) => one === index && wanted.includes(rows.kind[at]));
  };
  const chosenRow = () => (chosen ? rowOf(chosen) : -1);

  // Opens what hides the chosen row, and scrolls to it.
  function bring() {
    if (!chosen) return drawRows();
    if (chosenRow() < 0) {
      const { tree } = shown;
      const part = chosen.item !== undefined ? tree.bundleOf[chosen.item] : chosen.entry !== undefined ? tree.owner[chosen.entry] : -1;
      if (part >= 0) {
        const { group } = tree.bundles[part];
        if (!isOpen(kinds.group, group)) flip(opened.groups, group);
        if (chosen.entry !== undefined && !isOpen(kinds.item, part)) flip(opened.bundles, part);
        layRows();
      }
    }
    const box = $('tree');
    const top = chosenRow() * rowHeight;
    if (top >= 0 && (top < box.scrollTop || top > box.scrollTop + box.clientHeight - rowHeight)) box.scrollTop = top - box.clientHeight / 3;
    drawRows();
  }
  const flip = (set, index) => { if (!set.delete(index)) set.add(index); };
  function toggle(at) {
    if (rows.kind[at] === kinds.group) flip(opened.groups, rows.ref[at]);
    else if (rows.kind[at] === kinds.item) flip(opened.bundles, shown.tree.bundleOf[rows.ref[at]]);
    layRows();
  }

  const clock = (time) => (shown.time >= 10000 ? (time / 1000).toFixed(3) : time.toFixed(shown.kind === 'capture' ? 3 : 0));
  const began = (entry) => shown.stretchOf.get(entry)?.from ?? shown.entries[entry].t;

  function drawRows() {
    const box = $('tree');
    $('unit').textContent = shown?.time >= 10000 ? 'ms' : 'µs';
    if (!shown || rows.kind.length === 0) return;
    const first = Math.max(0, Math.floor(box.scrollTop / rowHeight) - 6);
    const last = Math.min(rows.kind.length, Math.ceil((box.scrollTop + Math.max(box.clientHeight, 200)) / rowHeight) + 6);
    const at = chosenRow();
    let text = '';
    for (let index = first; index < last; ++index) text += drawRow(index, index === at);
    $('rows').innerHTML = `<div style="transform:translateY(${first * rowHeight}px)">${text}</div>`;
    if (at >= first && at < last) box.setAttribute('aria-activedescendant', `row-${at}`);
    else box.removeAttribute('aria-activedescendant');
  }

  function drawRow(at, on) {
    const [kind, ref] = [rows.kind[at], rows.ref[at]];
    const { entries, items, groups, tree } = shown;
    const line = (type, depth, time, sides, open = null, near = false, plain = '') => `<div id="row-${at}" class="leaf ${type}${on ? ' chosen' : ''}${near ? ' near' : ''}" role="treeitem" aria-level="${depth}" aria-selected="${on}"${open === null ? '' : ` aria-expanded="${open}"`} data-row="${at}"${plain ? ` title="${escape(plain)}"` : ''}><span class="when">${time}</span>${sides.map((one, side) => `<span>${side === 0 ? `<b class="fold">${open === null ? '' : open ? '▾' : '▸'}</b>` : ''}${one}</span>`).join('')}</div>`;
    if (kind === kinds.group) {
      const group = groups[ref];
      return line(`step ${group.cause}`, 1, clock(began(group.from)), [`${escape(group.text)}${group.count > 1 ? ` <small>and ${group.count - 1} more</small>` : ''}`, resultOf(shown, group)], isOpen(kind, ref), false, group.text);
    }
    if (kind === kinds.item) {
      const part = tree.bundles[tree.bundleOf[ref]];
      const [place, many] = [part.items.indexOf(ref), part.items.length];
      const joined = many < 2 ? '' : ` joined${place === 0 ? ' top' : place === many - 1 ? ' end' : ''}`;
      const marked = shown.failures.marks.has(ref);
      const { register, write, data, answer } = items[ref];
      return line(`access ${groups[part.group].cause}${joined}${marked ? ' marked' : ''}`, 2, place === 0 ? clock(began(items[ref].from)) : '', sidesOf(items[ref], ref), place === many - 1 ? isOpen(kind, tree.bundleOf[ref]) : null, related.items.has(ref), marked ? `${register} = ${hex(write ? data : answer.data)}` : '');
    }
    if (kind === kinds.elsewhere) {
      const { from } = tree.bundles[ref];
      return line('usb', 3, '', [`<small>carried by ${entries[from].number ? `#${entries[from].number}` : 'the transfer'} above, together with other accesses</small>`]);
    }
    const one = entries[ref];
    if (one.way === 'mark') return line('mark', 1, clock(one.t), [`<b>⚑ ${escape(one.text)}</b>`], null, false, one.text);
    if (one.way === 'break') return line('mark', 1, clock(one.t), [`<i class="failed">${escape(one.text)}</i>`], null, false, one.text);
    return line(`usb ${one.way}${kind === kinds.entry ? ' alone' : ''}`, kind === kinds.entry ? 1 : 3, clock(began(ref)), [usbWords(one, ref)], null, related.entries.has(ref));
  }

  // One transfer in one line. The bytes stand last, so they are cut first if the room is small.
  function usbWords(one, index) {
    const back = one.way === 'in' || one.kind === 'Control IN';
    const wrong = EspTree.wrong(one) ? ` <i class="failed">${one.result ? escape(EspCapture.resultOf(one.result)) : one.bad ? escape(one.bad) : 'only partly accepted'}</i>` : '';
    const size = one.done === one.size ? count(one.done, 'byte') : `${one.done} of ${one.size} bytes`;
    const holds = one.way === 'control' ? '' : one.lost ? `<small class="lost">not decoded</small>` : '';
    return `<b class="way ${back ? 'back' : ''}">${back ? '← in' : 'out →'}${one.number ? ` #${one.number}` : ''}</b><span>${size}</span><span>${span(took(index))}</span>${wrong}${one.called === undefined ? '' : `<small class="gap" title="Time since the call before">${sinceLast(one, index)}</small>`}<small class="purpose">${escape(one.purpose ?? '')}</small>${holds}<small class="first">${(one.bytes.slice(0, 48).match(/../g) ?? []).join(' ')}</small>`;
  }
  const sinceLast = (one, index) => {
    let at = index - 1;
    while (at >= 0 && !shown.entries[at].number) --at;
    return at < 0 ? '' : `after ${span(Math.max(0, one.called - shown.entries[at].t))}`;
  };
  const took = (index) => {
    const one = shown.entries[index];
    const stretch = shown.stretchOf.get(index);
    return one.called !== undefined ? one.t - one.called : stretch ? stretch.to - stretch.from : 0;
  };

  // The instruction that a write puts into the program buffer.
  const instruction = (item) => {
    const text = item.program && item.register !== 'command' ? ProgramBuffer.textAt(item.program, Number(item.register.slice(7))) : null;
    return text ? ` <code class="instruction">${escape(text)}</code>` : '';
  };

  // An error in the answer of an access. It has the colour of its step.
  function errorWords({ failures: { steps, first, marks } }, index) {
    const errors = marks.get(index)?.errors;
    return errors ? ` <i class="${steps.get(first)?.proof === index ? 'failed' : 'tried'}">${errors.map((one) => `${one.label}, ${one.short}`).join(' and ')}</i>` : '';
  }

  function sidesOf(item, index) {
    if (item.k === 'access') {
      const refused = item.answer?.op ? `<i class="failed">${item.answer.op === 3 ? 'DMI busy' : 'refused'}</i>` : null;
      return [`<i class="verb ${item.write ? 'write' : 'read'}">${item.write ? 'write' : 'read'}</i> <b class="name-of">${escape(item.register)}</b>${item.write ? `<span class="given"> =${instruction(item)} ${word(item.data)}</span>${shown.failures.marks.get(index)?.clears ? ' <small>clear the error</small>' : ''}` : ''}`,
        refused ?? (!item.answer ? 'not fetched' : item.write ? item.answer.op === null ? 'not sampled' : '<i class="ok">accepted</i>' : `<span class="given">${word(item.answer.data)}</span>${errorWords(shown, index)}`)];
    }
    if (item.k === 'select') return [`<i class="verb">select</i> <b class="name-of">${escape(item.name)}</b>`, '<small>no response expected</small>'];
    if (item.k === 'dtmcs') return ['<i class="verb read">read</i> <b class="name-of">dtmcs</b>', word(item.answer)];
    if (item.k === 'fetch') return ['DMI nop, fetch the response', word(item.answer?.data)];
    return [`${item.bits} bits${item.ir ? ' of instruction' : ''}`, item.got ? `${item.bits} bits` : 'not sampled'];
  }

  function pick(at) {
    const [kind, ref] = [rows.kind[at], rows.ref[at]];
    if (kind === kinds.group) choose({ group: ref }, false);
    else if (kind === kinds.item) choose({ item: ref }, false);
    else choose({ entry: kind === kinds.elsewhere ? shown.tree.bundles[ref].from : ref }, kind === kinds.elsewhere);
  }
  $('tree').addEventListener('scroll', drawRows, { passive: true });
  $('tree').addEventListener('click', (event) => {
    const row = event.target.closest('[data-row]');
    if (!row) return;
    const at = Number(row.dataset.row);
    if (event.target.closest('.fold')?.textContent) return toggle(at);
    // The first click on a step also opens it, and a second click closes it.
    const again = chosenRow() === at;
    const kind = rows.kind[at];
    pick(at);
    if (kind === kinds.group ? again || !isOpen(kind, rows.ref[at]) : again && kind === kinds.item) toggle(at);
  });
  $('tree').addEventListener('keydown', (event) => {
    if (rows.kind.length === 0 || event.metaKey || event.ctrlKey || event.altKey) return;
    const at = chosenRow();
    const kind = rows.kind[at];
    const page = Math.max(1, Math.floor($('tree').clientHeight / rowHeight) - 1);
    const move = { ArrowUp: -1, ArrowDown: 1, PageUp: -page, PageDown: page, Home: -Infinity, End: Infinity }[event.key];
    const foldable = kind === kinds.group || kind === kinds.item;
    const open = foldable && isOpen(kind, kind === kinds.group ? rows.ref[at] : shown.tree.bundleOf[rows.ref[at]]);
    if (move) {
      pick(Math.min(rows.kind.length - 1, Math.max(0, at + move)));
      bring();
    } else if (event.key === 'ArrowRight' && foldable && !open) toggle(at);
    else if (event.key === 'ArrowLeft' && foldable && open) toggle(at);
    else if (event.key === 'ArrowLeft' && at >= 0) {
      const depth = (one) => ({ [kinds.group]: 1, [kinds.item]: 2, [kinds.usb]: 3, [kinds.elsewhere]: 3 }[rows.kind[one]] ?? 1);
      let up = at;
      while (up > 0 && depth(up) >= depth(at)) --up;
      if (depth(up) < depth(at)) {
        pick(up);
        bring();
      }
    } else if ((event.key === 'Enter' || event.key === ' ') && foldable) toggle(at);
    else return;
    event.preventDefault();
    event.stopPropagation();
  });
  new ResizeObserver(drawRows).observe($('tree'));

  // Details

  // What each of these transfers holds, in one pass, since there can be very many accesses.
  function contentsOf(list) {
    const result = new Map(list.map((index) => [index, []]));
    for (const item of shown.items) {
      if (item.k === 'fetch') continue;
      for (let at = item.from; at <= item.to; ++at) if (shown.entries[at].way === 'out') result.get(at)?.push(item);
      if (item.back === undefined) continue;
      for (let at = item.since ?? item.back; at <= item.back; ++at) if (at === item.back || (shown.entries[at].way === 'in' && shown.entries[at].done > 0)) result.get(at)?.push(item);
    }
    return result;
  }

  // An access with its value, as it stands in what is sent, or in what returns.
  function heldName(item, out) {
    if (item.k !== 'access') return out ? nameOf(item) : `answer to ${nameOf(item)}`;
    const value = out ? item.write ? item.data : null : item.write || item.answer?.op ? null : item.answer?.data ?? null;
    if (out) return `${nameOf(item)}${value === null ? '' : ` = ${hex(value)}`}`;
    return item.answer?.op ? `${item.register} ${item.answer.op === 3 ? 'busy' : 'refused'}` : value === null ? `${item.register} ${item.write && item.answer?.op === 0 ? 'accepted' : 'not sampled'}` : `${item.register} is ${hex(value)}`;
  }

  // The log of some transfers. A live session does not know the columns that only a file has.
  let logRows = 100; // Very many rows would make the page slow, so more come on request.
  function transferLog(list) {
    const { entries, file } = shown;
    const part = list.slice(0, logRows);
    const held = contentsOf(part);
    const rows = part.map((index) => {
      const one = entries[index];
      const out = one.way === 'out';
      const items = held.get(index);
      const all = items.slice(0, 20).map((item) => heldName(item, out));
      const holds = items.length ? `${all[0]}${items.length > 1 ? `, +${items.length - 1}` : ''}` : one.lost ? 'not decoded' : one.drain ? 'IN pipe drained' : out ? 'only clocks' : 'part of an answer';
      const wrong = EspTree.wrong(one);
      const result = one.result ? EspCapture.resultOf(one.result) : one.bad ?? (wrong ? 'partly accepted' : 'OK');
      const cells = [`<button data-entry="${index}">${one.number ? `#${one.number}` : index + 1}</button>`, clock(began(index)), `<b class="way ${out ? '' : 'back'}">${out ? 'out →' : '← in'}</b>`, `<span title="${escape(all.join('\n'))}">${escape(holds)}</span>`,
        `${one.done === one.size ? one.done : `${one.done} of ${one.size}`}${wrong && !file ? ` <i class="failed">${escape(result)}</i>` : ''}`, span(took(index)),
        ...(file ? [sinceLast(one, index).replace('after ', ''), wrong ? `<i class="failed">${escape(result)}</i>` : result, escape(one.purpose)] : []), `${(one.bytes.slice(0, 32).match(/../g) ?? []).join(' ')}${one.bytes.length > 32 ? ' …' : ''}`];
      return `<tr data-entry="${index}">${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`;
    }).join('');
    const sum = (way) => {
      const mine = list.filter((index) => entries[index].way === way);
      return `${count(mine.length, 'transfer')} with ${count(mine.reduce((total, index) => total + entries[index].done, 0), 'byte')} in ${span(mine.reduce((total, index) => total + took(index), 0))}`;
    };
    const names = ['No.', shown.time >= 10000 ? 'ms' : 'µs', 'Direction', 'JTAG', 'Bytes', file ? 'Call' : 'Duration', ...(file ? ['Gap before', 'Result', 'Purpose'] : []), 'First bytes'];
    return `<p class="totals"><b class="way">out →</b> ${sum('out')}<br><b class="way back">← in</b> ${sum('in')}</p>
<div class="transfers" tabindex="0" role="region" aria-label="The transfers"><table><thead><tr>${names.map((name) => `<th scope="col">${name}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>${list.length > logRows ? `<p class="note">These are the first ${logRows} of ${list.length.toLocaleString('en-US')}. <button data-more="1">Show more</button></p>` : ''}`;
  }
  const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
  const pairs = (list) => `<dl class="pairs">${list.filter(([, value]) => value !== null && value !== undefined && value !== '').map(([name, value, why]) => `<dt>${name}</dt><dd>${value}${why ? ` <small>${why}</small>` : ''}</dd>`).join('')}</dl>`;

  // What OpenOCD wrote into its own log meanwhile. The places come from counting transfers.
  function spoken(from, to) {
    const { messages, placed, kind, level } = shown;
    if (kind === 'capture') return '';
    if (kind !== 'details') return '<p class="note">Set the OpenOCD log level to 4 and send the command again to see here what OpenOCD was doing.</p>';
    if (level === 3) return '<p class="note">The lines of this command are in the OpenOCD log. Only log level 4 says which transfer each belongs to.</p>';
    if (!placed) return '<p class="note">OpenOCD\'s log and the transfers do not fit together here, so its lines are not placed.</p>';
    const mine = messages.filter((one) => one.before >= from && one.before <= to && !/^log_(batch|dmi)/.test(one.function));
    return `<h4>OpenOCD log</h4>${mine.length === 0 ? '<p>It wrote nothing.</p>' : mine.slice(0, 60).map((one) => `<p class="spoken"><small>${escape(one.file)} ${one.line}, ${escape(one.function)}</small> ${escape(one.text.replace(/^\[[\w.]+\] /, ''))}</p>`).join('')}${mine.length > 60 ? `<p class="note">And ${mine.length - 60} more lines.</p>` : ''}`;
  }

  function drawDetail() {
    $('detail').innerHTML = !shown ? '<p>Send a command first.</p>'
      : !chosen ? `${shown.file ? fileDetail(shown) : ''}<p class="empty">Click a bar or a line to see what was sent, what was answered, and what both mean.</p>`
        : chosen.item !== undefined ? itemDetail(shown.items[chosen.item]) : chosen.entry !== undefined ? entryDetail(chosen.entry) : groupDetail(chosen.group);
    $('detail').scrollTop = 0;
    signal = null;
    if (chosen?.entry !== undefined && shown.entries[chosen.entry].bytes) explain(0);
    signals.draw();
  }

  // What the file says about itself.
  function fileDetail({ file, entries, time }) {
    const names = { producer: ['Written by'], adapter: ['Adapter'], clock: ['Host clock'], clock_resolution_ns: ['Clock resolution', ' ns'], base_speed_khz: ['Base JTAG clock', ' kHz'], divisor: ['Clock divisor'] };
    const { chain } = file;
    const usb = entries.filter((one) => one.number);
    const taps = chain ? `<h4>JTAG scan chain</h4><div class="taps">${chain.taps.map((one) => `<b>${escape(one.name)}</b><span>${one.code === null ? 'no IDCODE' : word(one.code)}${one.expects !== null && one.code !== null && one.expects !== one.code ? ` <i class="failed">not the expected ${hex(one.expects)}</i>` : ''}</span><small>${one.enabled ? one.bypassed ? 'in BYPASS' : 'selected' : 'not in the chain'}, instruction of ${one.length} bits</small>`).join('')}</div><p class="note">As OpenOCD noted it at ${span(chain.t)}.</p>` : '';
    return `<h3>The recording</h3>${file.warnings.map((one) => `<p class="slow">${escape(one)}</p>`).join('')}${pairs([
      ['Length', span(time)], ['USB transfers', usb.length.toLocaleString('en-US')], ['Marks', String(entries.filter((one) => one.way === 'mark').length)],
      ['Written', file.written ? escape(new Date(file.written).toLocaleString('en-GB')) : null], ['File format', escape(file.version)],
      ...file.facts.map(([key, value]) => {
        const [name, unit = ''] = names[key] ?? [key];
        return [escape(name), escape(value + unit)];
      }),
    ])}${taps}<p class="note">The times are those of the computer that ran OpenOCD, before and after each call into its USB library. They are not times on the cable or in the chip.</p>`;
  }

  // Counts the reads that follow a send, since only those wait for the chip.
  const rounds = (list) => {
    let [trips, last] = [0, null];
    for (const { entry } of list) {
      const { way, drain } = shown.entries[entry] ?? {};
      if (way === 'in' && !drain && last !== 'in') ++trips;
      if (way) last = way;
    }
    return trips;
  };

  function groupDetail(number) {
    const group = shown.groups[number];
    const mine = shown.stretches.filter((one) => one.group === number);
    const time = mine.reduce((sum, one) => sum + one.to - one.from, 0);
    const { why, proof, label } = shown.failures.steps.get(number) ?? {};
    const seen = proof === undefined ? '' : ` Seen in <button class="to-step" data-item="${proof}">${escape(shown.items[proof].register)} = ${hex(shown.items[proof].answer.data)}</button>, ${label}.`;
    return `<h3>${escape(group.text)}</h3><p class="fact">${resultOf(shown, group)}</p>
${why ? `<p>${escape(why)}${seen}</p>` : ''}<p>${EspTime.causes[group.cause]}. ${reasons[group.kind] ?? reasons[group.cause]}</p>
<p>It took <b>${span(time)}</b> with ${count(rounds(mine), 'round trip')}, which is ${percent(time / shown.time)} of the ${shown.file ? 'recording' : 'command'}.</p>
${ProgramBuffer.runs(group.items.map((index) => shown.items[index])).map((run) => `<h4>Program buffer${run.count > 1 ? `, ${count(run.count, 'time')}` : ''}</h4>${ProgramBuffer.table(run.program)}<p${run.error ? ' class="failed"' : ''}>${run.outcome}</p>`).join('')}
<h4>USB transfers</h4>${transferLog(carriers({ group: number }))}${spoken(group.from, group.to)}`;
  }

  // The bytes of a transfer in lines of 16. Each one can be clicked to see its meaning.
  function hexDump(bytes) {
    const list = bytes.match(/../g) ?? [];
    let text = '';
    for (let at = 0; at < list.length; at += 16) text += `<span class="offset">${at.toString(16).padStart(4, '0')}</span><span>${list.slice(at, at + 16).map((one, index) => `<i data-byte="${at + index}">${one}</i>`).join(' ')}</span>`;
    return `<div class="dump" id="dump" tabindex="0" role="group" aria-label="${list.length} bytes. Left and right arrows go from one to the next">${text}</div><div id="meaning" aria-live="polite"></div>`;
  }
  let byte = 0;
  function explain(at) {
    const cell = $('dump')?.querySelector(`[data-byte="${at}"]`);
    if (!cell) return;
    byte = at;
    signal = null;
    $('dump').querySelector('.on')?.classList.remove('on');
    cell.classList.add('on');
    const one = shown.entries[chosen.entry];
    const digits = one.bytes.slice(at * 2, at * 2 + 2);
    if (one.way === 'out') $('meaning').innerHTML = `<p>Byte ${at} is two commands for the adapter.</p><dl class="codes">${EspBytes.commands(shown.entries, chosen.entry, at).map((part, half) => `<dt><code>${digits[half]}</code></dt><dd>${escape(part.text)}</dd>`).join('')}</dl>`;
    else if (one.way === 'in') {
      const left = one.bits === undefined ? 8 : Math.max(0, Math.min(8, one.bits - at * 8));
      const seen = EspBytes.captured(one, at);
      $('meaning').innerHTML = `<p>Byte ${at} holds what TDO showed at ${left === 8 ? '8 clocks' : count(left, 'clock')}, the first on the left.</p><p class="bits">${seen.slice(0, left).join(' ')}${left < 8 ? ` <small>${seen.slice(left).join(' ')} only fills the byte</small>` : ''}</p>`;
    }
  }
  $('detail').addEventListener('keydown', (event) => {
    const move = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -16, ArrowDown: 16 }[event.key];
    if (!move || event.target.id !== 'dump') return;
    event.preventDefault();
    explain(byte + move);
  });

  // When a call began and ended, and what OpenOCD asked for. Only a file has all this.
  function facts(one, index) {
    const near = (step) => {
      for (let at = index + step; at >= 0 && at < shown.entries.length; at += step) if (shown.entries[at].number) return shown.entries[at];
      return null;
    };
    const [last, next] = [near(-1), near(1)];
    const time = (value) => (shown.time >= 10000 ? `${(value / 1000).toFixed(6)} ms` : exact(value));
    const purposes = { Flush: 'OpenOCD had nothing more to add', 'Buffer full': 'the buffer for sending was full', 'IN high water': 'enough answers were due, so they were read early', Response: 'OpenOCD needed the answer', Drain: 'nothing was expected, only the pipe was emptied' };
    return pairs([
      ['Called', time(one.called)], ['Returned', time(one.t)], ['The call took', `<b>${exact(one.t - one.called)}</b>`],
      ['Since the call before', last ? exact(one.called - last.t) : 'nothing before it'], ['Until the next call', next ? exact(next.called - one.t) : 'nothing after it'],
      ['Purpose', escape(one.purpose), purposes[one.purpose]],
      ['Requested', count(one.size, 'byte')], ['Transferred', count(one.done, 'byte'), one.way === 'in' && one.done < one.size && !one.result ? 'less than requested is normal here' : ''],
      ['Result', one.result ? `<i class="failed">${escape(EspCapture.resultOf(one.result))}, ${one.result}</i>` : one.way === 'out' && one.done < one.size ? '<i class="failed">OK, but only partly accepted</i>' : '<i class="ok">OK</i>'],
      ['Timeout', `${one.timeout.toLocaleString('en-US')} ms`], ['Endpoint', `0x${one.endpoint.toString(16).padStart(2, '0')}`],
      ['JTAG queue', one.queue === null ? null : String(one.queue)], ['Driver flush', one.way === 'control' ? null : String(one.flush)],
      ['TDO bits expected', one.way === 'control' ? null : one.bits.toLocaleString('en-US')], ['Offset in the buffer', one.offset ? String(one.offset) : null],
    ]);
  }

  function entryDetail(index) {
    const one = shown.entries[index];
    const file = one.called !== undefined;
    if (one.way === 'mark') return `<h3>⚑ ${escape(one.text)}</h3><p>A mark at ${span(one.t)}. Somebody, or a script, wrote it with <code>espusbjtag capture mark</code>.</p><p class="note">What stands between two marks happened between them. That does not prove that the command in the mark caused it.</p>`;
    if (one.way === 'break') return `<h3>${escape(one.text)}</h3><p>At ${span(one.t)}. ESP Debug Lab stops decoding here, since ${escape(one.loses)}. It goes on after the next reset of the TAPs.</p>`;
    if (one.way === 'control') {
      const { setup } = one;
      const known = { SETDIV: 'It sets the speed of the JTAG clock with a divisor.', SETIO: 'It sets the JTAG pins directly, past the stream of commands.', GETTDO: 'It asks for the level of TDO.', SET_CHIPID: 'It tells the adapter which chip it debugs.', GET_DESCRIPTOR: 'It reads what the adapter says about itself.' };
      return `<h3>Control transfer, ${escape(setup.name)}</h3><p>${known[setup.name] ?? 'ESP Debug Lab does not know this request.'} It does not pass through the stream of JTAG commands.</p>${facts(one, index)}<h4>Its setup packet</h4>${pairs([['Request type', `0x${setup.type.toString(16).padStart(2, '0')}`], ['Request', String(setup.request)], ['Value', `0x${setup.value.toString(16)}`], ['Index', String(setup.index)], ['Length', String(setup.length)]])}${one.bytes ? `<h4>Data</h4>${hexDump(one.bytes)}` : ''}`;
    }
    const out = one.way === 'out';
    const inside = contents(index);
    const names = inside.slice(0, 40).map((at) => `<li><button data-item="${at}">${escape(nameOf(shown.items[at]))}</button></li>`).join('');
    const group = groupOf({ entry: index });
    const wrong = EspTree.wrong(one);
    return `<h3>${out ? 'A transfer to the adapter' : 'An answer from the adapter'}${one.number ? `, #${one.number}` : ''}</h3>
<p>${file ? `The call took <b>${span(took(index))}</b>${wrong ? '.' : ' and went well.'}` : `${span(took(index))} ${out ? 'passed since the last answer. OpenOCD prepared this and sent it.' : 'passed since the question. That holds the way over USB twice, the JTAG clocks, and the time the adapter needs.'}`}${wrong && one.result ? ` <i class="failed">It failed with ${escape(EspCapture.resultOf(one.result))}, ${one.result}.</i>` : ''}</p>
${one.lost ? `<p class="slow">This could not be decoded. The reason is "${escape(one.lost)}".</p>` : ''}<h4 class="side${out ? '' : ' received'}">${count(one.done, 'byte')}${one.done !== one.size ? ` of ${one.size}` : ''}</h4>${one.bytes ? hexDump(one.bytes) : `<p>${shown.file?.bare ? 'This recording does not hold the bytes.' : 'No bytes.'}</p>`}
${one.refused ? `<p class="failed">The adapter did not take the other ${count(one.refused.length / 2, 'byte')}.</p>` : ''}<p class="note">${out ? `Each half of a byte is one command for the adapter. Together they make ${count(one.clocks, 'JTAG clock')}.${shown.speed && one.clocks ? ` Those need ${span(one.clocks / shown.speed * 1000)} at ${shown.speed / 1000} MHz.` : ''}` : one.result ? 'Nothing after this can be decoded until the TAPs are reset.' : one.done === 0 ? 'The adapter had nothing ready yet. OpenOCD asks again.' : 'Each bit is what TDO showed at one clock that asked for it, the lowest bit first.'}</p>
${names ? `<h4>${out ? 'The JTAG accesses in it' : 'Which answers are in it'}</h4><ul class="steps">${names}</ul>${inside.length > 40 ? `<p class="note">And ${inside.length - 40} more.</p>` : ''}` : ''}${group !== null ? `<h4>What it is part of</h4><ul class="steps"><li><button data-group="${group}">${paint(shown.groups[group].text)}</button></li></ul>` : ''}
${file ? `<h4>The USB call</h4>${facts(one, index)}<p class="note">Both times are taken by OpenOCD around the call.${out ? ' OK says that the adapter took the bytes, not that the clocks already ran.' : ''}</p>` : ''}${spoken(index, index)}`;
  }

  function wire({ op, data, address }, width, words) {
    const value = (one, size) => (one === null || one === undefined ? '<small>not sampled</small>' : bits(one, size));
    return `<div class="wire"><span>${words[0]}</span><span class="bits">${value(op, 2)} <small>${words[1]}</small></span><span>data</span><span class="bits">${value(data, 32)}</span><span>address</span><span class="bits">${value(address, width)}</span></div>`;
  }

  function itemDetail(item) {
    const from = `<h4>USB transfers</h4>${transferLog(range(item.from, item.back ?? item.to).filter((one) => /^(in|out)$/.test(shown.entries[one].way)))}`;
    if (item.k === 'select') return `<h3>Select ${escape(item.name)}</h3><p>The JTAG instruction chooses which register the next scans reach. The other TAPs in the chain get BYPASS, so they only pass bits on.</p>${from}`;
    if (item.k === 'dtmcs') return `<h3>Read <code>dtmcs</code></h3><p>${escape(debugRegisters.dtmcs.about)} OpenOCD looks here whether an access came too early.</p>${item.answer === null ? '' : `<p class="fact">${word(item.answer)}</p>${fields(debugRegisters.dtmcs, item.answer)}`}${from}`;
    if (item.k !== 'access') return `<h3>A scan of ${item.bits} bits</h3>${item.sent ? `<h4 class="side">Host request →</h4><p class="bits">${item.sent}</p>` : ''}${item.got ? `<h4 class="side received">← Target response</h4><p class="bits">${item.got}</p>` : ''}${from}`;
    const register = debugRegisters[item.register.replace(/^progbuf\d+$/, 'progbuf')];
    const { answer } = item;
    let text = `<h3>${item.write ? 'Write' : 'Read'} <code>${escape(item.register)}</code></h3><p>${escape(register?.about ?? '')}</p><h4 class="side">Host request →</h4>${item.write ? `<p class="fact">${word(item.data)}${instruction(item)}</p>${fields(register, item.data)}${item.register === 'command' && item.program ? `<h4>The program that it runs</h4>${ProgramBuffer.table(item.program)}` : ''}` : '<p>A read request for this register</p>'}${wire(item, item.width, ['operation', ['nothing', 'read', 'write'][item.op] ?? 'reserved'])}<h4 class="side received">← Target response</h4>`;
    if (!answer) text += '<p>The answer was not fetched in this recording.</p>';
    else {
      if (answer.op === 3) text += '<p class="failed">Busy. The debug module had not finished the access before. OpenOCD has to clear this and ask again.</p>';
      else if (answer.op === 2) text += '<p class="failed">The access was refused.</p>';
      else if (item.write) text += '<p><i class="ok">Accepted.</i> This does not say that the hart has obeyed.</p>';
      else if (answer.data !== null) text += `<p class="fact">${word(answer.data)}</p>${fields(register, answer.data)}`;
      text += wire(answer, item.width, ['status', { 0: 'success', 2: 'failed', 3: 'busy' }[answer.op] ?? '']);
    }
    return `${text}<p class="note">Each side is one JTAG scan of ${item.bits} bits. ${item.bits > 34 + item.width ? `${item.bits - 34 - item.width === 1 ? 'One bit belongs' : `${item.bits - 34 - item.width} bits belong`} to the other TAPs. ` : ''}The answer comes back during the scan after its question.</p>${from}`;
  }

  // Signals. One scan at a time, with a cursor that leads from a clock to its bit and its bytes.

  let signal = null; // The scan that is drawn, its clocks, and the clock under the cursor.

  // Where to look for what is chosen. An access has two scans, one for its question and one
  // in which its answer comes back.
  function signalFor(answer = false) {
    const { items, entries } = shown;
    if (chosen.entry !== undefined) {
      const clock = /^(in|out)$/.test(entries[chosen.entry].way) && !entries[chosen.entry].lost ? EspSignals.clockOf(entries, chosen.entry, byte) : null;
      return clock === null ? null : { index: EspSignals.scanAt(shown, clock), clock };
    }
    const own = chosen.item ?? shown.groups[chosen.group].items.find((one) => items[one].k === 'access') ?? shown.groups[chosen.group].items[0];
    return { own, index: answer ? items[own].carrier : own, answer, clock: null };
  }

  function scene() {
    if (!shown || !chosen) return '<p class="empty">Click a bar or a line to see its JTAG signals.</p>';
    signal ??= signalFor();
    if (!signal || signal.index < 0) {
      const { bytes, lost } = shown.entries[chosen.entry];
      return `<p>${!bytes && shown.file?.bare ? 'This recording does not hold the bytes, so its signals are not known.' : lost ? `This transfer could not be decoded, so its signals are not known. The reason is "${escape(lost)}".` : 'No JTAG clock belongs to this.'}</p>`;
    }
    const { items, entries } = shown;
    const item = items[signal.index];
    signal.clocks = EspSignals.scan(shown, signal.index);
    const { clocks } = signal;
    const shifting = item.ir ? Jtag.shiftIr : Jtag.shiftDr;
    let place = 0;
    signal.places = clocks.map((one) => (one.state === shifting ? place++ : null));
    const own = signal.own === undefined ? null : items[signal.own];
    const before = Scans.answered(items, signal.index);
    const list = (key, cell) => {
      const found = new Map();
      for (const one of clocks) if (one[key] !== null && one.state !== null) cell(one, found);
      return [...found].map(([entry, cells]) => `<div class="cells ${key}"><b>${key === 'out' ? 'out →' : '← in'} ${entries[entry].number ? `#${entries[entry].number}` : entry + 1}</b><span>${[...cells].map((at) => `<button data-cell="${entry}:${at}" title="Byte ${at}" tabindex="-1">${[0, 1].map((half) => `<i data-half="${half}">${entries[entry].bytes[at * 2 + half]}</i>`).join('')}</button>`).join('')}</span></div>`).join('');
    };
    const add = (found, entry, at) => {
      if (!found.has(entry)) found.set(entry, new Set());
      found.get(entry).add(at);
    };
    const start = clocks.findIndex((one) => one.clock === signal.clock);
    return {
      sides: own?.k === 'access' ? [{ name: 'question', text: 'Request', pressed: !signal.answer }, { name: 'answer', text: 'Response', pressed: signal.answer, missing: own.carrier === undefined && 'The answer was not fetched in this recording' }] : [],
      before: signal.index > 0,
      after: signal.index < items.length - 1,
      sentence: `${item.bits}-bit scan. It sends <b>${escape(Scans.sends(item))}</b>${before ? ` and returns the response to <b>${escape(nameOf(before))}</b>` : ''}.`,
      clocks: clocks.map((one) => ({ ...one, state: Jtag.names[one.state] ?? null })),
      bands: Scans.bands(item, signal.places),
      carriers: `<h4>USB OUT bytes of these clocks</h4>${list('out', (one, found) => add(found, one.out, one.digit >> 1))}
<h4 class="received">USB IN bytes with TDO</h4>${list('back', (one, found) => add(found, one.back, one.bit >> 3)) || '<p>OpenOCD did not ask for TDO here.</p>'}
<p class="note">ESP Debug Lab rebuilds this from the USB bytes. The order and the levels are right, but the time of each clock is not recorded, so the even spacing is not to scale. TDO is dashed where OpenOCD did not ask for it.</p>`,
      // The first bit that was asked for says more than the way into the scan.
      start: start >= 0 ? start : Math.max(0, signal.places.indexOf(item.lead && item.k !== 'select' ? item.lead : 0)),
    };
  }

  const signals = Signals.panel($('signals'), {
    scene,
    meaning: (at) => (signal.places[at] === null ? null : Scans.meaning(shown.items, signal.index, signal.places[at], debugRegisters)),
    moved: (at) => { signal.clock = signal.clocks[at].clock; },
    mark(at) {
      const { out, digit, back, bit } = signal.clocks[at];
      const cell = `.out [data-cell="${out}:${digit >> 1}"]`;
      return [cell, `${cell} [data-half="${digit & 1}"]`, ...(back === null ? [] : [`.back [data-cell="${back}:${bit >> 3}"]`])];
    },
    find(cell) {
      const [entry, at] = cell.split(':').map(Number);
      return signal.clocks.findIndex((one) => (one.out === entry && one.digit >> 1 === at) || (one.back === entry && one.bit >> 3 === at));
    },
    side(name) {
      signal = signalFor(name === 'answer');
      signals.draw();
    },
    move: (step) => goToScan(signal.index + step),
  });

  // Goes to another scan. The list and the timeline follow. A scan that only fetches an answer
  // has no line of its own, so the access that it answers is chosen.
  function goToScan(index) {
    const item = shown.items[index];
    const answer = item.k === 'fetch' && item.for >= 0;
    choose({ item: answer ? item.for : index });
    if (answer) {
      signal = signalFor(true);
      signals.draw();
    }
  }

  // The chip and its code

  function drawChip() {
    if (!seen || state?.running) {
      const text = `<p>${session ? state?.running === false ? 'The registers could not be read yet.' : 'The target is running. Halt it to see this.' : 'The session has ended. Start it to see this.'}</p>`;
      $('listing').innerHTML = text;
      $('chip').hidden = true;
      return;
    }
    const old = new Map((before?.registers ?? []).map((one) => [one.name, one.value]));
    $('chip').hidden = false;
    $('registers').innerHTML = `${DebugHart.registers(seen.registers, (name, value) => (old.has(name) && old.get(name) !== value ? { kind: 'changed' } : null))}<p class="hint">Marked values changed since the halt before. ESP Debug Lab read these after the command, in ${span(seen.time)}.</p>`;
    for (const one of $('registers').querySelectorAll('[data-register]')) if (!names.has(one.dataset.register)) one.disabled = true;
    drawCode();
  }

  function drawCode() {
    const { where } = seen;
    if (!where) {
      $('listing').innerHTML = '<p class="empty">Add the ELF file of the application at the top to see its C code and instructions here. It is only read, and nothing is loaded into the chip.</p>';
      return;
    }
    const wrong = '<p class="wrong"><b>Not the app on the chip.</b> The chip has other code than this ELF file. Flash the app of this build, or add the ELF file of the app on the chip.</p>';
    if (where.missing) {
      $('listing').innerHTML = fits === false ? wrong : `<p>The file has no code at ${hex(state.pc)}. The chip may be in its ROM, or the file belongs to another application.</p>`;
      return;
    }
    const differs = fits === false || where.same === false;
    $('listing').innerHTML = (differs ? `${wrong}<p>The names and lines below are wrong for the chip.</p>` : '') + DebugHart.code(where, state.pc, differs ? null : new Set(points.list.map((one) => one.address)));
    DebugHart.centre($('listing'));
  }

  // Breakpoints

  const taken = () => points.list.filter((one) => one.hard).length + points.watched;
  const full = () => points.triggers !== null && taken() >= points.triggers;
  const halted = () => Boolean(session) && state?.running === false;

  function drawPoints() {
    const { list, watched, triggers } = points;
    $('point-count').textContent = list.length || '';
    for (const one of $('point').elements) one.disabled = busy || !halted();
    const rows = list.map(({ address, hard }) => `<li><code>${hex(address)}</code><span>${hard ? 'Hardware' : 'Software'}</span><button data-remove="${hex(address)}"${busy || !halted() ? ' disabled' : ''} aria-label="Remove the breakpoint at ${hex(address)}">Remove</button></li>`).join('');
    const use = triggers === null ? '' : `<p>${taken()} of ${triggers} hardware triggers in use${watched ? `, ${watched} of them by watchpoints` : ''}.</p>`;
    $('point-list').innerHTML = `${session && !halted() ? '<p>Halt the target to change breakpoints.</p>' : ''}${rows ? `<ul>${rows}</ul>` : '<p>No breakpoint is set. You can also click the left edge of a line in the code.</p>'}${use}${list.length > 1 ? `<button data-remove="all"${busy || !halted() ? ' disabled' : ''}>Remove all</button>` : ''}`;
  }

  $('point').addEventListener('submit', async (event) => {
    event.preventDefault();
    const wanted = { id: session.id, place: $('point-at').value };
    let found = null;
    await during(async () => { found = await ask('locate', { ...wanted, data: true }); });
    if (!found || !allowed($('point-kind').value, found.address, 2)) return;
    // The length of the instruction is read from the chip, so the address is checked before
    // that, and again with all of its bytes.
    found = null;
    await during(async () => { found = await ask('locate', wanted); });
    if (!found || !allowed($('point-kind').value, found.address, found.size)) return;
    if (await request(`bp ${hex(found.address)} ${found.size}${$('point-kind').value === 'hw' ? ' hw' : ''}`)) $('point-at').value = '';
  });
  $('point-list').addEventListener('click', (event) => {
    const { remove } = event.target.dataset;
    if (remove) operate(`rbp ${remove}`);
  });
  // One click never writes into flash, so it stops when the triggers are used up.
  $('listing').addEventListener('click', (event) => {
    const { point, size } = event.target.dataset;
    if (!point || busy || !halted()) return;
    const address = Number(point);
    if (points.list.some((one) => one.address === address)) operate(`rbp ${hex(address)}`);
    else if (full()) report(new Error(`All ${points.triggers} hardware triggers are in use. Remove a breakpoint first, or set this one with the Breakpoints form beside the code.`));
    else operate(`bp ${hex(address)} ${size} hw`);
  });
  // Memory and registers

  let memory = null; // What was read last, and what was written since.

  function drawMemory() {
    $('cells').innerHTML = memory ? EspMemory.table(memory) : '';
    if (!memory) {
      $('memory-note').textContent = 'No memory read yet. The page reads memory only when you press Read, Read heap, or Start under Live variables or Write watchpoint, since reading a peripheral can change it.';
      return;
    }
    $('memory-note').textContent = `${memory.place ? `This is ${memory.place}. ` : ''}${memory.stale ? 'The target has run since this was read. ' : ''}${memory.written.size ? 'Underlined values were written and not read back. Press Read to see what the chip holds. ' : ''}${memory.stale || memory.written.size ? '' : 'Click a value to change it. Marked values differ from the read before.'}`;
  }

  // The list shows the level that OpenOCD has, so also the old one if it did not take the new one.
  function showLevel() {
    for (const one of $('level').querySelectorAll('button')) one.setAttribute('aria-pressed', String(Number(one.dataset.level) === Number(level)));
  }
  $('level').addEventListener('click', async (event) => {
    const chosen = event.target.closest('[data-level]');
    if (!chosen || chosen.getAttribute('aria-pressed') === 'true') return;
    await operate(`debug_level ${chosen.dataset.level}`);
    showLevel();
  });

  // The address and the size in the form. The address is null if it is not usable.
  async function whichMemory() {
    const size = Number($('memory-size').value);
    let address = null;
    await during(async () => {
      const found = await ask('locate', { id: session.id, place: $('memory-at').value, data: true });
      if (found.address % size) throw new Error(`Values of ${size * 8} bits begin at a multiple of ${size}.`);
      ({ address } = found);
    });
    return { size, address };
  }

  // Writes values one after the other. They stand in the table as written until the next read.
  async function writeMemory(address, size, values) {
    if (!allowed('write', address, size * values.length)) return false;
    const list = values.map((one) => `0x${one.toString(16)}`);
    const answer = await operate(values.length === 1 ? `${{ 4: 'mww', 2: 'mwh', 1: 'mwb' }[size]} ${hex(address)} ${list[0]}` : `write_memory ${hex(address)} ${size * 8} {${list.join(' ')}}`);
    if (!answer || answer.failed) return false;
    for (const [index, value] of values.entries()) {
      const at = address + index * size;
      const place = memory?.size === size ? (at - memory.address) / size : -1;
      if (!(place in (memory?.values ?? []))) continue;
      memory.values[place] = value;
      memory.written.add(at);
    }
    drawMemory();
    if (!memory?.written.has(address)) $('memory-note').textContent = `Written at ${hex(address)}, and not read back. Press Read to see what the chip holds.`;
    return true;
  }

  $('write').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!$('read').reportValidity()) return;
    let values;
    try {
      values = $('memory-values').value.trim().split(/[\s,]+/).map((one) => EspMemory.number(one, Number($('memory-size').value)));
    } catch (error) {
      report(error);
      return;
    }
    const { size, address } = await whichMemory();
    if (address !== null) await writeMemory(address, size, values);
  });

  $('read').addEventListener('submit', async (event) => {
    event.preventDefault();
    const { size, address } = await whichMemory();
    if (address === null || !allowed('read', address, size * Number($('memory-count').value))) return;
    const answer = await operate(`${{ 4: 'mdw', 2: 'mdh', 1: 'mdb' }[size]} ${hex(address)} ${$('memory-count').value}`);
    if (!answer || answer.failed) return;
    const old = new Map(memory?.size === size ? memory.read.map((value, index) => [memory.address + index * size, value]) : []);
    const read = EspMemory.parse(answer.output);
    memory = { address, size, read, values: [...read], old, written: new Set(), stale: false, place: EspMap.at(session.target, address) };
    drawMemory();
  });
  $('cells').addEventListener('click', (event) => {
    const { cell } = event.target.dataset;
    if (cell === undefined || busy || !session) return;
    const { size } = memory;
    const address = Number(cell);
    EspMemory.edit(event.target, (text) => {
      try {
        writeMemory(address, size, [EspMemory.number(text, size)]);
      } catch (error) {
        report(error);
      }
    });
  });

  $('registers').addEventListener('click', (event) => {
    const { register } = event.target.dataset;
    if (!register || busy || !halted()) return;
    EspMemory.edit(event.target, (text) => {
      try {
        operate(`reg ${register} ${hex(EspMemory.number(text, 4))}`);
      } catch (error) {
        report(error);
      }
    });
  });
  // Only a register that OpenOCD lists for this core can be read or written here.
  let names = new Set();
  function checkName() {
    const name = $('register-name').value.trim();
    $('register-name').setCustomValidity(!name || names.has(name) ? '' : `OpenOCD's reg command lists no register ${name} for this chip.`);
  }
  function drawNames(all) {
    names = new Set(all);
    $('register-names').innerHTML = all.map((one) => `<option value="${escape(one)}"></option>`).join('');
    checkName();
  }
  $('register-name').addEventListener('input', checkName);
  $('register-value').addEventListener('input', () => {
    $('register').querySelector('button').textContent = $('register-value').value.trim() ? 'Write' : 'Read';
  });
  $('register').addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = $('register-value').value.trim();
    let value;
    try {
      value = text ? hex(EspMemory.number(text, 4)) : 'force';
    } catch (error) {
      report(error);
      return;
    }
    const answer = await operate(`reg ${$('register-name').value.trim()} ${value}`);
    if (answer) $('register-answer').textContent = answer.output.map((one) => one.text).join(' ') || (answer.failed ? 'This failed.' : 'Done.');
  });

  // Variables of the running app. The server reads them, and the page asks for what it saw.

  let following = false; // Whether more writes to a variable are wanted.
  let watched = null; // The samples since the last Start, and how it stands.
  let spot = null; // The place in the plots that the reader points at.
  function sayLive(text, bad = false) {
    $('live-said').textContent = text;
    $('live-said').classList.toggle('bad', bad);
  }
  const kindOf = () => $('live-as').value;
  function drawLive() {
    $('live-found').hidden = $('live-kind').hidden = !watched?.samples.length;
    $('live-on').textContent = session && watched?.on ? 'on' : '';
    $('live-when').textContent = '';
    if (!watched) {
      $('live-about').textContent = 'No variables monitored yet. Add the ELF file, name up to four global or static variables of 4 bytes, and press Start while the app runs.';
      return sayLive('');
    }
    const { on, paused, problem, cut, samples } = watched;
    const { time, gaps, where } = VariableView.draw($('live-found'), watched, { kind: kindOf(), aim: spot });
    sayLive(problem || (!on ? `${count(samples.length, 'sample')} in ${(time / 1000).toFixed(1)} s${gaps ? `, with ${count(gaps, 'gap')}` : ''}.` : paused ? `Paused, since ${paused}.` : 'Watching.'), Boolean(problem));
    $('live-when').textContent = where ? `${where}.` : '';
    $('live-about').textContent = `${cut ? 'Only the last five minutes are kept. ' : ''}Sampled at about 10 Hz without halting the target. Changes shorter than the sampling interval can be missed, and the variables are sampled one after the other.`;
    return undefined;
  }
  $('live-as').addEventListener('change', drawLive);
  VariableView.point($('live-found'), (place) => {
    spot = place;
    drawLive();
  });
  const haveVariables = () => (watched ? { run: watched.run, seen: watched.seen } : undefined);
  // An answer can come late or twice, or be the first that tells of a run.
  function hearVariables(report) {
    if (!report || report.run < watched?.run) return;
    const { samples, first, cut, ...rest } = report;
    if (report.run !== watched?.run) watched = { samples: [], seen: 0, cut: false };
    else if (report.on && !watched.on) return;
    watched.samples.push(...samples.slice(Math.max(0, watched.seen - first)));
    watched.seen = Math.max(watched.seen, first + samples.length);
    const over = watched.samples.length - VariableView.kept;
    if (over > 0) watched.samples.splice(0, over);
    Object.assign(watched, rest, { cut: watched.cut || cut || over > 0 });
    drawLive();
  }
  const liver = (work) => () => during(() => work().catch((error) => {
    sayLive(error.message, true);
    if (error.over) throw error;
  }));
  $('live-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const names = $('live-names').value.trim().split(/[\s,]+/);
    liver(async () => hearVariables((await ask('variables', { id: session.id, start: true, names })).variables))();
  });
  const stopLive = async () => hearVariables((await ask('variables', { id: session.id, haveVariables: haveVariables() })).variables);
  $('live-stop').addEventListener('click', liver(stopLive));
  // What can be done in the Memory tab. `kinds` are the views that it has.
  function allowMemory(kinds) {
    $('memory-views').hidden = kinds.length < 2;
    for (const button of document.querySelectorAll('[data-memory]')) button.hidden = !kinds.includes(button.dataset.memory);
    viewMemory(kinds[0]);
  }
  function viewMemory(name) {
    for (const button of document.querySelectorAll('[data-memory]')) button.setAttribute('aria-pressed', button.dataset.memory === name);
    $('memory-cells').hidden = name !== 'cells';
    $('memory-live').hidden = $('live-acts').hidden = name !== 'live';
    $('memory-heap').hidden = $('heap-acts').hidden = name !== 'heap';
    $('memory-changes').hidden = $('changes-acts').hidden = name !== 'changes';
  }
  for (const button of document.querySelectorAll('[data-memory]')) button.addEventListener('click', () => viewMemory(button.dataset.memory));
  drawLive();

  // The code that writes to a variable. Each call to the server is one short piece of the search.
  function sayChanges(text, bad = false) {
    $('changes-said').textContent = text;
    $('changes-said').classList.toggle('bad', bad);
  }
  let changed = null; // What the last search found.
  function drawChanges(found) {
    changed = found;
    $('changes-found').innerHTML = found ? Changes.draw(found) : '';
    $('changes-about').textContent = found ? '' : 'A hardware watchpoint on a global or static variable of 1, 2 or 4 bytes. It lists the lines of code that write to it while it watches, and can halt the target at a value. Each write halts the app for a moment, so its timing changes. Writes by DMA are not seen.';
  }
  const followChanges = () => during(async () => {
    const [name, until] = ['changes-name', 'changes-until'].map((id) => $(id).value.trim());
    let given = { start: true, name, reset: $('changes-from').value === 'reset', ...(until && { until }) };
    let writes = 0;
    let answer = null;
    following = true;
    $('changes-stop').disabled = false;
    drawChanges(null);
    try {
      while (following && !answer?.by && !answer?.full && !answer?.stopped) {
        sayChanges(`Watching. ${count(writes, 'write')} so far.`);
        answer = await ask('changes', { id: session.id, ...given });
        given = {};
        writes += answer.writes;
        ({ state } = answer);
        if (answer.rows.length) drawChanges({ ...answer, name });
      }
      if (answer.by) sayChanges(`Halted at the value after ${count(writes, 'write')}.`);
      else if (answer.full) sayChanges(`Stopped after ${count(writes, 'write')}, since each one slows the app down. It runs on.`);
      else if (answer.stopped) sayChanges(`The target halted for another reason after ${count(writes, 'write')}, such as a crash or a breakpoint.`, true);
      else {
        ({ state } = await ask('changes', { id: session.id, stop: true }));
        sayChanges(`Stopped after ${count(writes, 'write')}.`);
      }
    } catch (error) {
      sayChanges(error.message, true);
      if (error.over) throw error;
    } finally {
      following = false;
      age();
      drawChip();
    }
  });
  $('changes-form').addEventListener('submit', (event) => {
    event.preventDefault();
    followChanges();
  });
  $('changes-stop').addEventListener('click', () => { following = false; });
  drawChanges(null);

  // The heap of the halted app. A reading stays until the next one, and says when it was taken.
  function sayHeap(text = 'Halt the target, then read. It needs the ELF file of the app.', bad = false) {
    $('heap-said').textContent = text;
    $('heap-said').classList.toggle('bad', bad);
  }
  let heaped = null; // The last reading.
  function drawHeap(found, focus = null) {
    heaped = found;
    if (found) HeapView.draw($('heap-found'), found, focus);
    else $('heap-found').replaceChildren();
  }
  const readHeap = (focus = null) => during(async () => {
    drawHeap(null);
    sayHeap('Reading the RAM. This can take some seconds.');
    try {
      const { ram, ...found } = await ask('heap', { id: session.id });
      drawHeap({ ...found, ram: bytesOf(ram) }, focus);
      $('heap-damage').hidden = !found.damaged;
      sayHeap(`Read at ${new Date().toLocaleTimeString('en-GB')}.`);
    } catch (error) {
      sayHeap(error.message, true);
      if (error.over) throw error;
    }
  });
  $('heap-read').addEventListener('click', () => readHeap());
  $('heap-damage').addEventListener('click', () => $('crash-now').click());
  sayHeap();

  // The cache counters of the running app. The server looks at them, and the page asks for what it saw.

  let counted = null; // The samples since the last Start, and how it stands.
  const longest = 36000; // The samples of one hour. After that the old ones are thinned out.
  // Only some chips have counters that are known here. For the others there is no Cache monitor tab.
  function allowCache(target) {
    const known = Boolean(CacheCounters.of(target));
    $('tab-cache').hidden = !known;
    $('cache-views').hidden = !CacheCounters.of(target)?.searched;
    viewCache('counters');
  }
  function sayCache(text, bad = false) {
    $('cache-said').textContent = text;
    $('cache-said').classList.toggle('bad', bad);
  }
  function drawCache() {
    $('cache-found').hidden = !counted;
    $('cache-on').textContent = session && counted?.on ? 'on' : '';
    if (!counted) {
      $('cache-about').textContent = 'No cache samples yet. Press Start while the app runs. It switches on the cache counters of the chip, and Stop switches them off. The app is not changed and not halted.';
      return sayCache('');
    }
    const { on, own, paused, problem, samples } = counted;
    const { time, gaps, full, most } = CacheView.draw($('cache-found'), counted);
    sayCache(problem || (!on ? `${count(samples.length, 'sample')} in ${(time / 1000).toFixed(1)} s${gaps ? `, with ${count(gaps, 'gap')}` : ''}.`
      : paused ? `Paused, since ${paused}. These are the numbers since Start.` : 'Counting. These are the numbers of the last second.'), Boolean(problem));
    $('cache-about').textContent = `${full ? 'A saturated counter stays so until the chip is reset. ' : ''}${on && !own ? 'The app uses these counters itself, so they are only read here. ' : ''}A miss is a line that had to come from the next level. Green is below 5%, orange below 20%, and red is more.${most === null ? '' : ` The L2 counts two accesses for each line that an L1 asks for, so memory that is read in order shows at most ${most}% there.`}`;
    return undefined;
  }
  // How much of the run the page has. The server keeps the rest.
  const have = () => (counted ? { run: counted.run, seen: counted.seen } : undefined);
  // An answer can come late or twice, or be the first that tells of a run.
  function hearCache(report) {
    if (!report || report.run < counted?.run) return;
    const { samples, first, ...rest } = report;
    if (report.run !== counted?.run) counted = { samples: [], seen: 0 };
    else if (report.on && !counted.on) return;
    counted.samples.push(...samples.slice(Math.max(0, counted.seen - first)));
    counted.seen = Math.max(counted.seen, first + samples.length);
    if (counted.samples.length > longest) counted.samples = CacheCounters.thin(counted.samples);
    Object.assign(counted, rest);
    drawCache();
  }
  // What went wrong stands beside the buttons, where the reader looks.
  const cacher = (work) => () => during(() => work().catch((error) => {
    sayCache(error.message, true);
    if (error.over) throw error;
  }));
  $('cache-start').addEventListener('click', cacher(async () => hearCache((await ask('cache', { id: session.id, start: true })).cache)));
  const stopCache = async () => hearCache((await ask('cache', { id: session.id, have: have() })).cache);
  $('cache-stop').addEventListener('click', cacher(stopCache));
  function viewCache(name) {
    for (const button of document.querySelectorAll('[data-cache]')) button.setAttribute('aria-pressed', button.dataset.cache === name);
    $('cache-counters').hidden = name !== 'counters';
    $('cache-spots').hidden = $('spots-acts').hidden = name !== 'spots';
    $('cache-acts').hidden = name !== 'counters';
  }
  for (const button of document.querySelectorAll('[data-cache]')) button.addEventListener('click', () => viewCache(button.dataset.cache));
  drawCache();

  // The functions with the cache misses. The page asks for each step, so it can stop at any time.

  let spots = null; // The functions of the last search, and those the reader named.
  let searching = false;
  function saySpots(text, bad = false) {
    $('spots-said').textContent = text;
    $('spots-said').classList.toggle('bad', bad);
  }
  function drawSpots(value = spots) {
    spots = value;
    if (spots?.list.length) Hotspots.draw($('spots-found'), spots.list, aside ? null : openSpot);
    else $('spots-found').textContent = '';
    $('spots-about').innerHTML = !spots ? 'No hotspot scan yet. Press Find hotspots while the app runs.'
      : `${DebugWords.sure('confirmed')}Hardware counts, as the median of up to 10 calls. They include callees, interrupts and other tasks that ran during the call.<br>${DebugWords.sure('estimated')}The attribution score, from 0 to 100, is the correlation between a function’s instruction share and the line fills, adjusted for how many of them it can explain. ${escape(spots.about)}`;
  }
  const openSpot = ({ name, address }) => during(async () => {
    const { where } = await ask('source', { id: session?.id, address });
    tab('code');
    $('listing').innerHTML = `<p>This is ${escape(name)} from Hotspots. The marked line is where it begins, and not where the chip is.</p>${DebugHart.code(where, address, null)}`;
    DebugHart.centre($('listing'));
  });
  function hearSpot({ state: next, points: now, ...found }) {
    state = next;
    points = now;
    spots.list = Hotspots.add(spots.list, found);
    drawSpots();
  }
  const ended = () => (state.running ? '' : ' The target has halted, which may be a crash.');
  // Both use the same counters, so the monitor ends first. What it counted stays.
  async function freeCounters() {
    if (counted?.on) await stopCache();
  }
  async function findSpots() {
    const wanted = 60;
    let answer = null;
    let trouble = '';
    await freeCounters();
    searching = true;
    $('spots-cancel').hidden = false;
    try {
      for (let index = 0; index < wanted && searching; ++index) {
        saySpots(`Taking sample ${index + 1} of ${wanted}.`);
        answer = await ask('suspect', { id: session.id, first: index === 0, sure });
        sure = false;
        ({ state, tracing } = answer);
        if (answer.crashed && !answer.count) {
          sure = true;
          return saySpots(`${replaces} or Find hotspots once more.`, true);
        }
        if (answer.problem) trouble = ` ${answer.problem}`;
        if (!answer.more) break;
      }
      if (!answer.count) return saySpots(trouble.trim() || (state.running ? 'No sample could be counted, since the app clears the counters itself.' : 'The target did not run on until the end of the first sample.'), true);
      saySpots(`Reading ${count(answer.count, 'sample')}. This can take half a minute.`);
      const { list, fills, count: samples } = await ask('suspects', { id: session.id });
      drawSpots({ about: `It is based on ${count(samples, 'sample')}.`, list: list.map((one) => ({ ...one, why: 'waiting' })) });
      if (!list.length) return saySpots(fills ? `The samples had ${count(fills, 'line fill')}, but no function stands out.${ended()}` : `The data cache had no misses in ${count(samples, 'sample')}.${ended()}`, Boolean(ended()));
      let done = 0;
      for (const { name, address } of list) {
        if (!searching || !state.running) break;
        saySpots(`Counting the calls of ${name}, ${done + 1} of ${list.length}.`);
        hearSpot(await ask('calls', { id: session.id, place: hex(address) }));
        done++;
      }
      const [first] = Hotspots.sort(spots.list);
      return saySpots(`${first.fills?.middle ? `Done. ${first.name} has the most, with ${count(first.fills.middle, 'line fill')} in one call.` : done ? 'Done. None of the counted calls had a line fill.' : 'Stopped before a call was counted.'}${trouble}${ended()}`, Boolean(trouble || ended()));
    } finally {
      searching = false;
      $('spots-cancel').hidden = true;
      drawChip();
    }
  }
  async function countSpot() {
    const place = $('spots-name').value.trim();
    await freeCounters();
    saySpots(`Counting the calls of ${place}.`);
    const answer = await ask('calls', { id: session.id, place });
    if (!spots) drawSpots({ about: 'You named this function yourself.', list: [] });
    hearSpot(answer);
    drawChip();
    const { name, calls, fills, why } = answer;
    saySpots(calls ? `${name} has ${count(fills.middle, 'line fill')} in one call, from ${count(calls, 'call')}.${ended()}` : `${{ quiet: `${name} was not called while ESP Debug Lab waited.`, slow: `One call of ${name} takes longer than 3 s, or it never returns.`, cleared: 'The counters were cleared or ran full during the call.', stopped: 'The target stopped before the call was over.' }[why]}${why === 'stopped' ? '' : ended()}`, !calls || Boolean(ended()));
  }
  const searcher = (work) => () => during(() => work().catch((error) => {
    saySpots(error.message, true);
    if (error.over) throw error;
  }));
  // Without traces there are no suspects, but a function that the reader names can be counted.
  $('spots-find').addEventListener('click', searcher(() => findSpots().catch((error) => {
    throw /no trace component/.test(error.message) ? Object.assign(new Error(`${error.message} You can still name a function below.`), { over: error.over }) : error;
  })));
  $('spots-cancel').addEventListener('click', () => { searching = false; });
  $('spots-one').addEventListener('submit', (event) => {
    event.preventDefault();
    searcher(countSpot)();
  });
  drawSpots();

  const bytesOf = (base64) => Uint8Array.from(atob(base64), (one) => one.charCodeAt(0));

  // The hardware trace. OpenOCD takes it and esp-riscv-trace reads it.

  let traced = null; // The calls and the instructions of the last one.
  let profiled = null; // The hot lines and the flame graph of the last profile.
  let sampling = false; // Whether more samples are wanted.
  let view = 'calls';
  let sure = false; // Whether the reader was told that the trace of a crash would be lost.
  function sayTrace(text, bad = false) {
    $('trace-said').textContent = text;
    $('trace-said').classList.toggle('bad', bad);
  }
  const nothing = {
    calls: 'No trace captured yet. Press Start, let the app run or crash, then Stop and retrieve trace.',
    hot: 'No profile yet. Press Profile while the app runs.',
  };
  // The statistics of the trace, worked out once for each, and how they are shown.
  let figured = { of: null, model: null };
  let statsScope = null;
  let statsGroup = 'pc';
  let pointed = null; // The line of Instructions that a PC of the statistics points at.
  const figures = () => {
    if (figured.of !== traced) figured = { of: traced, model: traced ? TraceStats.build(traced) : null };
    return figured.model;
  };
  function drawStats() {
    const model = figures();
    if (!model) return $('trace-stats').replaceChildren(Object.assign(document.createElement('p'), { textContent: aside ? 'The saved session does not have this.' : nothing.calls, className: 'stats-said' }));
    const scope = model.whole && (statsScope ?? 'whole') === 'whole' ? 'whole' : 'window';
    const group = scope === 'window' && statsGroup === 'kind' ? 'pc' : statsGroup;
    return TraceStats.draw($('trace-stats'), model, {
      scope, group,
      choose: (one, other) => {
        [statsScope, statsGroup] = [one, other];
        drawStats();
      },
      open: (at) => {
        view = 'code';
        pointed = at;
        drawTrace();
      },
    });
  }
  function drawTrace(value = traced) {
    if (value !== traced) pointed = null;
    traced = value;
    const text = /^(calls|code)$/.test(view);
    const stats = view === 'stats';
    const content = text ? traced?.[view] : profiled?.[view];
    $('trace-save').hidden = text || stats || !profiled;
    $('trace-about').innerHTML = text || stats ? escape(`${view === 'code' && traced?.about ? 'The last instructions of the captured trace. ' : ''}${traced?.about ?? ''}`) : profiled ? DebugWords.sure('estimated') + escape(profiled.about) : '';
    for (const button of document.querySelectorAll('[data-trace]')) button.setAttribute('aria-pressed', button.dataset.trace === view);
    $('trace-stats').hidden = !stats;
    $('trace-profiled').hidden = text || stats || !content;
    $('trace-text').hidden = stats || !$('trace-profiled').hidden;
    if (stats) drawStats();
    else if (!text && content) (view === 'hot' ? Profile.lines : Profile.flame)($('trace-profiled'), view === 'hot' ? content : Profile.tree(content));
    else if (content) {
      const lines = (view === 'calls' ? ToolText.calls(content) : ToolText.paint(content)).split('\n');
      const at = view === 'code' && pointed !== null && pointed < lines.length ? pointed : null;
      if (at !== null) lines[at] = `<mark id="trace-at">${lines[at]}</mark>`;
      $('trace-text').innerHTML = lines.join('\n');
      if (at !== null) {
        $('trace-at').scrollIntoView({ block: 'center' });
        $('trace-text').focus({ preventScroll: true });
        return;
      }
    } else $('trace-text').textContent = (!text && profiled?.problem ? profiled.problem : aside ? 'The saved session does not have this.' : text ? nothing.calls : nothing.hot);
    // The newest is at the end.
    $('trace').scrollTop = text && traced ? $('trace').scrollHeight : 0;
  }
  const replaces = 'The chip still has the trace of its last crash, which a new one replaces. Press Retrieve crash trace under Instruction trace to keep it,';
  async function startTrace() {
    sayTrace('Starting.');
    const answer = await ask('trace', { id: session.id, start: true, sure });
    sure = Boolean(answer.crashed);
    if (sure) return sayTrace(`${replaces} or Start once more.`, true);
    await take(answer);
    return answer.failed ? sayTrace(answer.problem ?? answer.output.map((one) => one.text).join(' '), true)
      : sayTrace(`The trace runs. Let the app work or crash, then stop it.${state.running ? '' : ' The target is halted, so press Resume first.'} A reset ends the trace without a result.`);
  }
  async function stopTrace() {
    sayTrace('Reading the trace. This can take some seconds.');
    const answer = await ask('trace', { id: session.id });
    sure = false;
    await take(answer);
    const said = answer.output.map((one) => one.text).join(' ');
    // OpenOCD would say here that the capture has to be stopped, which it cannot do for this app.
    if (/dump/.test(answer.command) && /is capturing/.test(said)) return sayTrace('This app records its trace itself, so it can be read only after the app has crashed.', true);
    if (answer.failed) return sayTrace(said, true);
    const { problem, raw, ...found } = answer.trace;
    const frozen = answer.output.some((one) => /frozen by a panic/.test(one.text));
    const about = frozen ? 'Oldest first. The app crashed at the end.' : `Oldest first.${/stop$/.test(answer.command) ? ' The last calls belong to the halt itself.' : ''}`;
    if (!/^(calls|code|stats)$/.test(view)) view = 'calls';
    // What cannot be read here can still be saved with the session.
    const unread = problem && `The trace could not be read, but it is saved with the session. ${problem}`;
    drawTrace({ ...(problem ? { calls: unread, code: unread } : found), about: problem ? '' : about, raw: bytesOf(raw) });
    return problem ? sayTrace(unread, true) : sayTrace('Done.');
  }
  // The page asks for each sample, so that it can stop at any time and keep what it has.
  async function takeProfile() {
    const wanted = 20;
    let answer = null;
    let trouble = null;
    sampling = true;
    $('trace-cancel').hidden = false;
    try {
      for (let index = 0; index < wanted && sampling; ++index) {
        sayTrace(`Taking sample ${index + 1} of ${wanted}.`);
        answer = await ask('sample', { id: session.id, first: index === 0, sure });
        sure = false;
        state = answer.state;
        tracing = answer.tracing;
        if (answer.crashed && answer.count) trouble = 'The app crashed, and the chip still has the trace of that. Press Retrieve crash trace to get it.';
        else if (answer.problem && (state.running || tracing)) trouble = answer.problem;
        if (!answer.more) break;
      }
    } catch (error) {
      // The samples until then are still good, unless the session is over.
      if (error.over || !answer?.count) throw error;
      trouble = error.message;
    } finally {
      sampling = false;
      $('trace-cancel').hidden = true;
    }
    if (answer.crashed && !answer.count) {
      sure = true;
      return sayTrace(`${replaces} or Profile once more.`, true);
    }
    if (!answer.count) return sayTrace(trouble ?? (state.running ? 'The app did not run on until the end of the first sample.' : 'The target is halted. Press Resume first, since a profile needs a running app.'), true);
    const { count: samples } = answer;
    terminal.tell('esp riscv_trace start loop, esp riscv_trace stop', `ESP Debug Lab took ${count(samples, 'sample')} for a profile.`);
    sayTrace(`Reading ${count(samples, 'sample')}. This can take some seconds.`);
    const { flame, hot, problem } = await ask('profile', { id: session.id });
    profiled = { flame, hot, problem, about: `Sampled profile, ${count(samples, 'sample')}. Shares are of instructions, not of time.` };
    view = hot ? 'hot' : 'flame';
    drawTrace();
    return sayTrace(trouble ?? (state.running ? 'Done.' : `Done. The app halted, so there ${samples === 1 ? 'is' : 'are'} only ${count(samples, 'sample')}.`), Boolean(trouble));
  }
  $('trace-cancel').addEventListener('click', () => { sampling = false; });
  $('trace-save').addEventListener('click', () => save(new Blob([JSON.stringify(profiled.flame)], { type: 'application/json' }), `${$('name').textContent.toLowerCase()}.speedscope.json`));

  // What went wrong stands beside the buttons, where the reader looks.
  const tracer = (work) => () => during(() => work().catch((error) => {
    sayTrace(error.message, true);
    if (error.over) throw error;
  }));
  $('trace-start').addEventListener('click', tracer(startTrace));
  $('trace-profile').addEventListener('click', tracer(takeProfile));
  for (const id of ['trace-stop', 'trace-read']) $(id).addEventListener('click', tracer(stopTrace));
  for (const button of document.querySelectorAll('[data-trace]')) {
    button.addEventListener('click', () => {
      view = button.dataset.trace;
      pointed = null;
      drawTrace();
    });
  }
  drawTrace();

  // The sheets close like menus.
  addEventListener('pointerdown', (event) => {
    for (const menu of document.querySelectorAll('.menu')) if (!menu.contains(event.target)) menu.open = false;
  });
  for (const menu of document.querySelectorAll('.menu')) {
    menu.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      menu.open = false;
      menu.querySelector('summary').focus();
    });
  }

  // Timing, Details, Signals, Problems and Side by side are views under the JTAG tab, which shows the last of them again.
  function jtagView() {
    return document.querySelector('[data-jtag][aria-pressed=true]').dataset.jtag;
  }
  function looking(view) {
    return !$('jtag').hidden && jtagView() === view;
  }
  function tab(name) {
    if (name === 'jtag') name = $(`jtag-${jtagView()}`).hidden ? 'detail' : jtagView();
    const jtag = $(`jtag-${name}`) !== null;
    for (const button of document.querySelectorAll('[data-tab]')) {
      const on = button.dataset.tab === (jtag ? 'jtag' : name);
      button.setAttribute('aria-selected', on);
      button.tabIndex = on ? 0 : -1;
      $(button.dataset.tab).hidden = !on;
    }
    document.body.dataset.openTab = jtag ? 'jtag' : name;
    showPressed();
    // The code of a crash could not be scrolled while its tab was hidden.
    const listing = document.querySelector('#crash-tasks .listing');
    if (name === 'crash' && listing?.scrollTop === 0) DebugHart.centre(listing);
    if (jtag) {
      for (const button of document.querySelectorAll('[data-jtag]')) {
        const on = button.dataset.jtag === name;
        button.setAttribute('aria-pressed', on);
        $(button.dataset.jtag).hidden = !on;
      }
    }
    if (name === 'code' && seen && !state?.running) drawCode();
    if (name === 'signals') signals.draw();
    // What worked since the last error can have solved it.
    if (name === 'problems') terminal.reasons();
    if (!second && name !== 'beside') $('jtag-beside').hidden = true;
  }

  // Controls

  // The menu has the common commands, and the input suggests every one of OpenOCD's help.
  function drawCommands(all) {
    const known = new Set(all.map((one) => one.name));
    const has = (command) => command.split(' ').some((_, index, words) => known.has(words.slice(0, index + 1).join(' ')));
    const groups = Object.entries(espCommands).map(([group, list]) => [group, list.filter(([command]) => has(command))]).filter(([, list]) => list.length > 0);
    $('fill').innerHTML = `<option value="">Commands…</option>${groups.map(([group, list]) => `<optgroup label="${group}">${list.map(([command, text]) => `<option value="${command}">${command}. ${text}</option>`).join('')}</optgroup>`).join('')}`;
    $('every').innerHTML = all.map(({ name, usage, text }) => `<option value="${escape(name)}">${escape(`${usage} ${text}`.trim())}</option>`).join('');
  }

  // Flash keeps what is written to it, so such a command has to be sent twice.
  const lasting = /(?:^| )(flash (erase_|write_|fill|protect )|program(_esp(_bins)?)? )/;
  let asked = null;

  const danger = (typed) => {
    // Braces and quotes only hold words together, so they must not hide a command.
    const command = typed.replace(/[{}"]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!/^(help|usage)\b/.test(command) && lasting.test(command)) return `${typed} changes the flash, and there is no way back.`;
    if (/^bp \S+ \S+ hw$/.test(command) && full()) return `All ${points.triggers} hardware triggers are in use, so OpenOCD would write this breakpoint into the flash.`;
    return null;
  };

  // Like `operate`, but a command that changes flash has to come twice.
  async function request(command) {
    if (busy || !session) return null;
    const reason = danger(command);
    if (reason && asked !== command) {
      asked = command;
      report(new Error(`${reason} Send the same command again to confirm.`));
      return null;
    }
    return operate(command);
  }

  // Looks the address up in the map of the chip before a form sends it. A doubtful one has to
  // come twice, and then counts as meant until the session ends. The console is not checked.
  let meant = new Set();
  function allowed(action, address, bytes) {
    const { refuse, ask: doubt } = EspMap.check(session.target, action, address, bytes);
    const key = `${action} ${address} ${bytes}`;
    if (refuse || (doubt && !meant.has(key))) {
      report(new Error(refuse ?? `${doubt} Do the same again to confirm.`));
      meant.add(key);
      return false;
    }
    return true;
  }

  const terminal = EspConsole({ send: request, open: show });
  const uart = UartConsole({ crash: () => $('crash-now').click() });

  // Why the app crashed. The core dump that the app printed comes first, then the halted chip.
  let crashed = null;
  let awaited = null; // The first instruction of the panic handler, while a crash is awaited there, and whether the breakpoint is the reader's own.
  let panicked = null; // The same place after that, where a printed core dump is older than the crash.
  // A lockup leaves nothing behind, so the app runs again and halts before the panic handler does anything.
  async function awaitCrash() {
    const { address } = await ask('handler', { id: session.id });
    // A software breakpoint does not outlive the reset.
    const set = points.list.some((one) => one.hard && one.address === address);
    const own = set && awaited?.own !== false;
    awaited = null;
    for (const command of ['reset halt', ...(set ? [] : [`bp ${DebugWords.hex(address)} 2 hw`]), 'resume']) {
      const { failed } = await carryOut(command);
      if (failed) throw new Error(`OpenOCD could not run ${command}. The Command console says why.`);
      if (command !== 'reset halt') awaited = { address, own };
    }
    panicked = address;
    sayCrash('The app runs until the next exception, and is explained then.');
  }
  async function caught() {
    if (!session || busy || state?.running !== false || state.pc !== awaited?.address) return;
    const { address, own } = awaited;
    awaited = null;
    if (!own) await operate(`rbp ${DebugWords.hex(address)}`);
    $('crash-now').click();
  }
  let hunting = false; // Whether the code that damaged the heap is still wanted.
  // The app runs again until it does the same damage. Each call to the server is one short piece of that.
  async function findWriter(of, task) {
    let writes = 0;
    let answer = null;
    hunting = true;
    $('crash-stop').hidden = false;
    try {
      for (let given = { start: true, saved: crashed.search, of, task }; hunting && !answer?.by && !answer?.stopped; given = {}) {
        sayCrash(`The app runs again. ${count(writes, 'write')} to that place so far.`);
        answer = await ask('writer', { id: session.id, ...given });
        writes += answer.writes;
        ({ state } = answer);
        if (answer.damage) drawCrash({ ...crashed, damage: answer.damage });
      }
      if (answer.by) {
        const others = [crashed.by ?? []].flat().filter((one) => one.of !== answer.by.of || one.tcb !== answer.by.tcb);
        drawCrash({ ...crashed, by: [...others, answer.by] });
        sayCrash(`Found after ${count(writes, 'write')} to that place.`);
      } else if (answer.stopped) sayCrash('The app stopped, but this place was not damaged this time. An app that uses other addresses in each run cannot be searched this way. Heap poisoning in the settings of ESP-IDF finds the damage earlier.', true);
      else {
        ({ state } = await ask('writer', { id: session.id, stop: true }));
        sayCrash('The search was stopped.');
      }
    } catch (error) {
      sayCrash(error.message, true);
      if (error.over) throw error;
    } finally {
      hunting = false;
      $('crash-stop').hidden = true;
      age();
      drawChip();
    }
  }
  // Looks for who damaged the heap of a core dump file, on a board with the same build.
  async function searchOn(board) {
    const [report, { app, wanted }] = [crashed, field];
    putBack();
    try {
      await connect({ board, elf: app });
    } finally {
      drawCrash(report);
    }
    tab('crash');
    return findWriter(...wanted);
  }
  $('crash-stop').addEventListener('click', () => { hunting = false; });
  $('crash-found').addEventListener('click', (event) => {
    const { writer, at, heap, look, before: early } = event.target.closest('button')?.dataset ?? {};
    if (early !== undefined && session) during(awaitCrash);
    if (look) lookAt(...look.split(',').map(Number));
    const wanted = [writer, Number(at)];
    if (writer && field) field.wanted = wanted;
    if (writer) during(() => (field ? findBoards($('crash-boards')) : findWriter(...wanted)));
    if (heap) {
      tab('memory');
      viewMemory('heap');
      readHeap(Number(heap));
    }
    // It is the very file that the explanation comes from, as an ELF file for GDB and esp-coredump.
    if (event.target.closest('[data-core]')) save(new Blob([crashed.core]), `${$('name').textContent.toLowerCase()}-coredump-${crashed.from === 'dump' ? 'uart' : crashed.from}.elf`);
  });
  let lookAt = null; // Goes to a call of a task below the explanation.
  function drawCrash(value) {
    crashed = value;
    $('crash-boards').innerHTML = '';
    $('crash-found').innerHTML = Crash.draw(crashed, session ? true : field && 'board', EspMap.traces(session?.target));
    lookAt = Crash.look($('crash-tasks'), crashed ?? {});
  }
  $('crash-now').addEventListener('click', () => during(async () => {
    tab('crash');
    $('crash').scrollTop = 0;
    // The old answer goes at once, so that the next one is seen to be new.
    drawCrash(null);
    // What the app printed says why it restarted, also without its ELF file.
    const { signs, ...printed } = Crash.find(uart.contents()) ?? {};
    if (signs) drawCrash({ from: 'log', signs });
    if (fits === undefined) return sayCrash('Add the matching application ELF first. It resolves the symbols and source lines.', true);
    sayCrash('Looking at the crash. This can take some seconds.');
    try {
      const { core, ...found } = await ask('crash', { id: session.id, ...printed, old: !uart.listening() || (panicked !== null && state?.pc === panicked) });
      // A halted target tells of its own crash, and the printed one can be older.
      drawCrash({ ...found, ...(signs && !['chip', 'heap'].includes(found.from) && { signs }), ...(core && { core: bytesOf(core) }) });
      sayCrash();
    } catch (error) {
      sayCrash(error.message, !signs);
      // The page has to know if the session is over.
      if (error.over) throw error;
    }
    return undefined;
  }));
  $('crash-elf').addEventListener('click', () => $('file').click());
  // What stands beside the button. A warning is there too, where the reader looks.
  function sayCrash(text = 'From the core dump in the UART console, or else from the halted target, with the tools of ESP-IDF.', bad = false) {
    $('crash-how').textContent = text;
    $('crash-how').classList.toggle('bad', bad);
    $('crash-elf').hidden = field ? crashed !== null && !(crashed.from === 'log' && (!field.panic || field.panic.panic)) : !(bad && (fits === undefined || fits === false));
  }
  sayCrash();

  $('session').addEventListener('click', (event) => {
    const { target } = event;
    const button = target.closest('button, tr[data-entry]');
    const data = button?.dataset ?? {};
    if (data.do && data.do !== 'send') operate(data.do);
    else if (data.show !== undefined) {
      show(done[Number(data.show)]);
      if (shown.kind !== 'capture') summarize(shown);
    } else if (data.zoom) {
      lanes.press(data.zoom);
    } else if (data.tab) tab(data.tab);
    else if (data.jtag) tab(data.jtag);
    else if (data.group !== undefined) choose({ group: Number(data.group) });
    else if (data.more) {
      const { scrollTop } = $('detail');
      const { scrollTop: down } = $('detail').querySelector('.transfers');
      logRows += 500;
      drawDetail();
      $('detail').scrollTop = scrollTop;
      $('detail').querySelector('.transfers').scrollTop = down;
    } else if (data.item !== undefined) choose({ item: Number(data.item) });
    else if (data.entry !== undefined) choose({ entry: Number(data.entry) });
    else if (target.dataset.byte) explain(Number(target.dataset.byte));
  });
  $('compare').addEventListener('change', () => {
    second = $('compare').value === '' ? null : others[Number($('compare').value)];
    lanes.all();
    drawCost();
    drawBeside();
    tab(second ? 'beside' : 'cost');
  });

  $('fill').addEventListener('change', () => {
    const command = $('fill').value;
    $('fill').value = '';
    if (!command) return;
    $('line').value = command;
    $('hint').textContent = `${about.get(command)}. Change it as you like, then press Enter.`;
    $('line').focus();
  });
  addEventListener('keydown', (event) => {
    const move = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (move && event.target.closest('[role=tablist]')) {
      const tabs = [...document.querySelectorAll('[data-tab]')].filter((one) => !one.hidden);
      const next = tabs[(tabs.indexOf(event.target) + move + tabs.length) % tabs.length];
      tab(next.dataset.tab);
      next.focus();
      return;
    }
    if (!session || busy || event.metaKey || event.ctrlKey || event.altKey || event.target.closest('input, select')) return;
    const name = { h: 'halt', s: 'step', r: 'resume' }[event.key];
    if (name && !document.querySelector(`[data-do="${name}"]`).disabled) operate(name);
  });

  async function findBoards(box) {
    box.innerHTML = '<p>Looking for chips…</p>';
    let boards;
    try {
      let left;
      ({ boards, left } = await ask('find', {}));
      if (left) report(new Error(left));
    } catch (error) {
      box.innerHTML = '';
      throw error;
    }
    box.innerHTML = boards.length ? boards.map((one) => `<button data-board="${escape(one.id)}">Connect to ${escape(one.name)}<small>${escape(one.files.join(', '))}</small></button>`).join('')
      : '<p>No chip was found. Check the cable and that it is in the USB port for JTAG. If another OpenOCD uses the adapter, end that first.</p>';
  }
  // The page on github.io has no server that could look for a board.
  if (!local) {
    $('find').textContent = 'Set up live debugging';
    $('find').setAttribute('aria-controls', 'setup');
    $('find').setAttribute('aria-expanded', false);
    $('find-note').textContent = 'Needs a small server on your computer.';
  }
  $('find').addEventListener('click', () => {
    if (local) return during(() => findBoards($('boards')));
    $('setup').hidden = !$('setup').hidden;
    $('find').setAttribute('aria-expanded', !$('setup').hidden);
    return undefined;
  });
  for (const [id, go] of [['boards', (board) => connect({ board })], ['crash-boards', searchOn]]) {
    $(id).addEventListener('click', (event) => {
      const board = event.target.closest('[data-board]')?.dataset.board;
      if (board !== undefined) during(() => go(board));
    });
  }

  async function connect(chip) {
    // The consoles start empty. The recordings stay, so that two sessions can be compared.
    terminal.fill({ lines: [], log: [] });
    uart.fill([]);
    drawCrash(null);
    sayCrash();
    // A trace belongs to its chip, and so does the wish to replace the one of a crash.
    profiled = null;
    sure = false;
    drawTrace(null);
    sayTrace('');
    watched = null;
    drawLive();
    drawHeap(null);
    sayHeap();
    drawChanges(null);
    sayChanges('');
    counted = null;
    drawCache();
    drawSpots(null);
    saySpots('');
    const answer = await ask('connect', { board: chip.board });
    level = 2; // A new OpenOCD starts with this.
    showLevel();
    terminal.log(answer.log);
    session = answer;
    last = chip;
    drawCommands(answer.commands);
    drawNames(answer.registers);
    state = answer.state;
    seen = before = null;
    points = noPoints;
    yours = new Set();
    awaited = null;
    memory = null;
    meant = new Set();
    drawMemory();
    $('register-answer').textContent = '';
    $('elf-name').textContent = 'Add application ELF';
    drawFit(undefined);
    $('name').textContent = answer.board.replace(/ chip\b| \(.*/g, '');
    present(false);
    allowCache(answer.target);
    $('tab-trace').hidden = !EspMap.traces(answer.target);
    allowMemory(['cells', 'live', 'changes', 'heap']);
    document.title = `${answer.target}, debugged`;
    $('happened').innerHTML = headline('Now', '', [null, `OpenOCD ${escape(answer.version ?? '')} found the chip in ${span(answer.took)}.`]);
    $('next').innerHTML = headline('Next', '', [null, state.running ? 'Press Halt, then Step, and look where the time goes.' : 'The target is halted. Press Step, and look where the time goes.']);
    // The first recording is the search for the chip and its examination.
    second = null;
    await add(answer.recording);
    drawChip();
    if (chip.elf) await sendFile(chip.elf);
    if (!state.running) await inspect();
    drawChip();
    if (answer.left) report(new Error(answer.left));
  }

  // The chip can change its state without a command, and the cable can be pulled.
  let watching = false;
  let turn = 0;
  setInterval(async () => {
    // The cache counters are asked for more often than the state alone.
    if (++turn % 4 && !counted?.on && !watched?.on) return;
    if (!session || busy || watching || document.hidden) return;
    watching = true;
    const mine = session;
    try {
      const answer = await ask('state', { id: mine.id, have: have(), haveVariables: haveVariables(), awaited: awaited !== null });
      if (session !== mine) return;
      terminal.log(answer.log);
      hearCache(answer.cache);
      hearVariables(answer.variables);
      if (busy) return;
      const halted = state?.running && !answer.state.running;
      // While nothing changes, the code of a function that the reader has opened stays.
      const started = answer.state.running && (seen || !state?.running);
      // The registers of another core say nothing about this one.
      if (answer.passed || (state && answer.state.core !== state.core)) seen = before = null;
      state = answer.state;
      points = answer.points;
      if (answer.fits !== undefined && answer.fits !== fits) drawFit(answer.fits);
      if (tracing && !answer.tracing) sayTrace('The reset ended the trace. Start it again.');
      tracing = answer.tracing;
      drawButtons();
      // A look that failed is tried again.
      const unseen = !state.running && seen?.state.pc !== state.pc;
      if (unseen) await during(inspect);
      if (halted) {
        const point = points.list.some((one) => one.address === state.pc);
        const why = !point ? 'The target halted without a command' : yours.has(state.pc) ? 'The target reached your breakpoint' : 'The app crashed';
        $('happened').innerHTML = headline('Now', '', [null, coded(`${why}, at ${place()}.`)]);
      } else if (state.running) forget();
      if (halted || unseen || started) drawChip();
      caught();
    } catch (error) {
      if (session === mine && !busy) report(error);
    } finally {
      watching = false;
    }
  }, 500);

  // The session is over, but its recordings stay on the page.
  function stop() {
    asked = session = state = seen = before = null;
    tracing = false;
    if (counted?.on) {
      counted.on = false;
      drawCache();
    }
    if (watched?.on) {
      watched.on = false;
      drawLive();
    }
    points = noPoints;
    awaited = null;
    drawChip();
    drawButtons();
  }

  function leave() {
    stop();
    putBack();
    last = shown = second = null;
    field = null;
    delete document.body.dataset.file;
    document.body.removeAttribute('data-bare');
    $('tab-jtag').hidden = false;
    $('origin').hidden = true;
    $('session').hidden = $('logbook').hidden = $('program').hidden = true;
    $('start').hidden = false;
    uart.stop();
    $('boards').innerHTML = '';
    document.title = 'ESP Debug Lab';
  }
  const goodbye = () => { if (session) LabKey.post('/api/esp/close', JSON.stringify({ id: session.id }), { keepalive: true }).catch(() => {}); };
  addEventListener('pagehide', goodbye);
  $('close').addEventListener('click', () => during(async () => {
    if (!session) return leave();
    // What a running trace has goes away with the session.
    if (tracing) await stopTrace().catch(report);
    if (session && counted?.on) await stopCache().catch(report);
    if (session && watched?.on) await stopLive().catch(report);
    if (!session) return undefined;
    const { left } = await ask('close', { id: session.id });
    stop();
    if (left) report(new Error(left));
    $('happened').innerHTML = headline('Now', '', [null, 'The session has ended. Its recordings stay here.']);
    $('next').innerHTML = headline('Next', '', [null, 'Start the session again, or go back to the main menu.']);
    return undefined;
  }));
  // The server ends a session that still runs before it starts the next one.
  $('again').addEventListener('click', () => during(() => {
    stop();
    return connect(last);
  }));

  // What the page shows, a chip or a file, which is a recording or a log. A file has no commands
  // and no registers.
  function present(file, bare = false) {
    const log = file === 'log';
    field = null;
    document.body.toggleAttribute('data-bare', bare);
    $('tab-jtag').hidden = bare;
    $('start').hidden = true;
    $('start').after($('problem'));
    $('session').hidden = log;
    $('logbook').hidden = !log;
    if (file) uart.stop();
    else uart.find();
    $('program').hidden = false;
    if (file) document.body.dataset.file = file;
    else delete document.body.dataset.file;
    $('keep').hidden = Boolean(file);
    $('origin').hidden = Boolean(file); // The state already says that it is from a file.
    if (file) {
      last = null;
      $('close').textContent = `Close ${file}`;
    }
    $('again').hidden = Boolean(file);
    document.querySelector('[data-memory=live]').textContent = file ? 'Recorded variables' : 'Live variables';
    for (const id of ['tab-code', 'tab-memory', 'tab-trace', 'tab-crash']) $(id).hidden = Boolean(file);
    $('tab-cache').hidden = true;
    $('jtag-problems').hidden = file === 'recording';
    $('console').hidden = Boolean(file) && file !== 'session';
    $('commands').hidden = Boolean(file);
    $('another').hidden = !file;
  }

  function save(blob, name) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  }

  // A session as one file. A file that was opened takes the place of what the page has, which
  // comes back when the file is closed.
  const live = () => done.filter(({ kind }) => kind !== 'capture');
  $('keep').addEventListener('toggle', () => {
    const { log } = terminal.contents();
    $('keep-what').textContent = field ? `The file will have the explanation, ${field.panic ? 'the registers and the stack' : 'the code of the calls and the core dump itself'}, which ${field.panic ? 'hold' : 'holds'} memory of the device.` : `The file will have ${count(live().length, 'recording')}, the command console, ${count(log.length, 'line')} of OpenOCD and ${count(uart.contents().length, 'line')} of the UART console${traced ? ', the last hardware trace' : ''}${profiled ? ', the last profile' : ''}${counted?.samples.length ? ', the samples of the cache counters' : ''}${spots?.list.length ? ', the hotspots' : ''}${watched?.samples.length ? ', the values of the live variables, which can be private' : ''}${changed ? ', who changes the variable' : ''}${heaped ? ', the heap with the RAM of the chip, which can hold passwords' : ''}. That is everything the page still has.`;
  });
  $('keep-now').addEventListener('click', () => during(async () => {
    const now = new Date();
    const chip = $('name').textContent;
    const recordings = live();
    const about = { chip, openocd: recordings.at(-1)?.from ?? '', saved: now.toISOString() };
    const blob = await SessionFile.pack({ about, recordings, ...terminal.contents(), uart: uart.contents(), crash: crashed, trace: traced, profile: profiled, cache: counted?.samples.length ? counted : null, spots: spots?.list.length ? spots : null, variables: watched?.samples.length ? watched : null, heap: heaped, changes: changed });
    const two = (value) => String(value).padStart(2, '0');
    save(blob, `${chip.toLowerCase()}-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}.zip`);
    $('keep').open = false;
  }));

  function replace({ recordings, lines, log, uart: heard, crash, trace = null, profile = null, cache = null, spots: found = null, variables = null, heap = null, changes = null }) {
    done = recordings;
    shown = second = null;
    others = [];
    terminal.fill({ lines, log });
    uart.fill(heard);
    drawCrash(crash);
    profiled = profile;
    // The view that has something comes first.
    view = trace || !profile ? 'calls' : profile.hot ? 'hot' : 'flame';
    drawTrace(trace);
    counted = cache;
    drawCache();
    watched = variables;
    spot = null;
    drawLive();
    drawHeap(heap);
    drawChanges(changes);
    drawSpots(found);
    saySpots('');
  }
  function putBack() {
    if (!aside) return;
    const old = aside;
    aside = null;
    replace(old);
  }

  // What a file shows takes the place of what the page has, which comes back when the file is closed.
  function setAside() {
    putBack();
    uart.stop();
    aside = { recordings: done, ...terminal.contents(), uart: uart.contents(), crash: crashed, trace: traced, profile: profiled, cache: counted, spots, variables: watched, heap: heaped, changes: changed };
    ExplainView.forget();
  }

  // A core dump from a file, or the crash that `Crash.panicOf` found in a log. It is explained as soon as the ELF file of its app is there.
  function openDump(bytes, file, panic = null, signs = panic?.signs) {
    const kind = panic ? 'crash log' : 'core dump';
    setAside();
    present('core dump', true);
    $('close').textContent = `Close ${kind}`;
    replace({ recordings: [], lines: [], log: [], uart: [], crash: null });
    field = { bytes, panic, signs };
    $('name').textContent = file.name;
    $('elf-name').textContent = 'Add application ELF';
    document.title = `${file.name}, ${kind}`;
    $('happened').innerHTML = headline(panic ? 'Crash log' : 'Core dump', '', [null, `${escape(file.name)}`]);
    const more = !panic || panic.panic; // A log can have only the reset reasons.
    $('next').innerHTML = more ? headline('Next', '', [null, 'Add the ELF file of the app that made it. It must be from the same build.']) : '';
    $('tab-crash').hidden = false;
    if (signs) drawCrash({ from: 'log', signs });
    sayCrash(more ? 'Add the matching application ELF to resolve the symbols and source lines.' : 'From what the target printed.');
    drawButtons();
    tab('crash');
  }

  async function explainDump(file) {
    if (field.panic && !field.panic.panic) throw new Error('This log has no registers and no stack of a crash, so the ELF file cannot explain more.');
    const { signs } = field;
    drawCrash(signs ? { from: 'log', signs } : null);
    field.app = file;
    $('keep').hidden = true;
    $('elf-name').textContent = file.name;
    sayCrash('Looking at the crash. This can take some seconds.');
    try {
      const { core, chip, place, ...found } = await ask('dump', new Uint8Array(await new Blob([field.bytes, file]).arrayBuffer()), `?size=${field.bytes.length}&name=${encodeURIComponent(file.name)}${field.panic ? '&panic' : ''}`);
      drawCrash({ ...found, ...(signs && { signs }), ...(core && { core: bytesOf(core) }) });
      const target = chip ?? field.panic?.chip;
      if (target) $('name').textContent = target.toUpperCase().replace(/^ESP32(?=.)/, 'ESP32-');
      $('next').innerHTML = '';
      $('keep').hidden = false;
      sayCrash('');
      await Recent.keep('application', file, place);
    } catch (error) {
      sayCrash(error.message, true);
    }
  }

  async function openSession(content, file) {
    const { about, recordings, others: unknown } = content;
    // All of it is worked out before the page changes, since a damaged file can still fail here.
    try {
      for (const one of recordings) await complete(one);
    } catch {
      throw new Error('This session file is damaged.');
    }
    setAside();
    const bare = recordings.length === 0;
    present('session', bare);
    replace(content);
    $('tab-trace').hidden = !traced && !profiled;
    $('tab-crash').hidden = !crashed;
    $('tab-cache').hidden = !counted && !spots;
    $('cache-views').hidden = !spots;
    const results = Object.entries({ live: watched, changes: changed, heap: heaped }).filter(([, one]) => one).map(([kind]) => kind);
    $('tab-memory').hidden = !results.length;
    allowMemory(results);
    viewCache(spots && !counted ? 'spots' : 'counters');
    $('name').textContent = about.chip;
    document.title = `${about.chip}, saved session`;
    // The last failure is what most people look for.
    const last = recordings.findLast((one) => one.failed) ?? recordings.at(-1);
    try {
      if (last) show(last);
    } catch {
      leave();
      throw new Error('This session file is damaged.');
    }
    const saved = new Date(about.saved);
    $('happened').innerHTML = headline('Session', '', [null, `${escape(file.name)}${Number.isNaN(saved.getTime()) ? '' : `, saved on ${saved.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}`}${about.openocd ? ` with OpenOCD ${escape(about.openocd)}` : ''}.${unknown.length ? ` It also holds ${escape(unknown.join(', '))}, which this page cannot show.` : ''}`]);
    if (bare) $('next').textContent = '';
    else summarize(last);
    drawButtons();
    tab(bare ? 'crash' : 'detail');
  }

  const showLog = LogView();
  const openFile = (file) => file && during(async () => {
    if (session) throw new Error('End the session with the chip first. Then open the file.');
    if (file.size > 1 << 30) throw new Error('The file is larger than 1 GB.');
    const say = (words) => {
      $('opening').hidden = !words;
      $('opening').textContent = words;
    };
    if (await Zip.is(file)) {
      say(`Reading ${file.name}…`);
      try {
        await openSession(await SessionFile.read(file), file);
        await Recent.keep('recording', file);
      } finally {
        say('');
      }
      return undefined;
    }
    if (!await isCapture(file)) {
      const dump = file.size > 32 << 20 ? null : Crash.dumpOf(new Uint8Array(await file.arrayBuffer()));
      if (dump === 'app') {
        if (field) return explainDump(file);
        throw new Error('This is the ELF file of an app. Connect a board or open a core dump first, then add this file.');
      }
      if (dump) {
        const { signs } = file.size === dump.length ? {} : Crash.panicOf(await file.text()) ?? {};
        openDump(dump, file, null, signs);
        await Recent.keep('recording', file);
        return undefined;
      }
      if (file.size > 400 << 20) throw new Error('The log is larger than 400 MB.');
      say(`Reading ${file.name}…`);
      try {
        const text = await file.text();
        const panic = Crash.panicOf(text);
        if (panic) {
          openDump(new TextEncoder().encode(JSON.stringify(panic)), file, panic);
          await Recent.keep('recording', file);
          return undefined;
        }
        await showLog(text);
        putBack();
        present('log');
        $('name').textContent = file.name;
        await Recent.keep('recording', file);
      } finally {
        say('');
      }
      return undefined;
    }
    const worker = new Worker('esp-worker.js');
    try {
      say(`Reading ${file.name}…`);
      const buffer = await file.arrayBuffer();
      const recording = await new Promise((resolve, reject) => {
        worker.onerror = (event) => reject(new Error(`The recording could not be decoded. ${event.message ?? ''}`));
        worker.onmessage = ({ data }) => {
          if (data.share !== undefined) say(`Decoding ${file.name}, ${Math.round(data.share * 100)}%`);
          else if (data.error) reject(new Error(data.error));
          else resolve(data.recording);
        };
        worker.postMessage({ buffer, name: file.name }, [buffer]);
      });
      putBack();
      present('recording');
      $('name').textContent = file.name;
      await add(recording);
      tab('detail');
      await Recent.keep('recording', file);
    } finally {
      worker.terminate();
      say('');
    }
    return undefined;
  });
  // An example is a saved session that comes with the page. It opens where its story is.
  for (const button of document.querySelectorAll('[data-example]')) {
    button.addEventListener('click', () => during(async () => {
      const name = `${button.dataset.example}.zip`;
      const response = await fetch(`samples/${name}`).catch(() => null);
      if (!response?.ok) throw new Error('The example could not be loaded.');
      const file = new File([await response.blob()], name);
      await openSession(await SessionFile.read(file), file);
      for (const one of button.dataset.show.split(' ')) document.querySelector(one).click();
    }));
  }

  // The first eight bytes say what a dropped file is, whatever its name.
  const isCapture = async (file) => String.fromCharCode(...new Uint8Array(await file.slice(0, 8).arrayBuffer())) === '\x89OUJT\r\n\x1a';
  for (const id of ['capture', 'more']) {
    $(id).addEventListener('change', () => {
      openFile($(id).files[0]);
      $(id).value = '';
    });
    Recent.attach($(id), { kind: 'recording', types: [{ description: 'Recordings, saved sessions, core dumps and logs', accept: { 'application/octet-stream': ['.oujt', '.elf', '.bin', '.b64', '.core', '.dmp'], 'application/zip': ['.zip'], 'text/plain': ['.log', '.txt'] } }], open: ([file]) => openFile(file), report });
  }

  // Says beside the name of the ELF file whether it is that of the app on the chip.
  function drawFit(value) {
    fits = value;
    $('fit').hidden = !session || value === undefined;
    $('fit').className = value === true ? 'good' : value === false ? 'bad' : '';
    $('fit').textContent = { true: 'ELF verified', false: 'ELF mismatch', code: 'RAM code matches' }[value] ?? 'ELF not verified';
    $('fit').title = {
      true: 'The app on the chip has the hash of this file.',
      false: 'The app on the chip was built from another file, so the names and lines of this one are wrong for it.',
      code: 'The app keeps no hash of its ELF file in RAM. The code in RAM is the same, but the code in flash can differ.',
    }[value] ?? 'The app may not have started, or the ELF file has nothing to compare. Let the app run and halt it, then it is compared.';
  }

  async function sendFile(file) {
    const answer = await ask('elf', new Uint8Array(await file.arrayBuffer()), `?id=${session.id}&name=${encodeURIComponent(file.name)}`);
    $('elf-name').textContent = answer.name;
    drawFit(answer.fits);
    sayCrash();
    return answer.place;
  }
  const useFile = (file) => file && (session || field) && during(async () => {
    if (file.size > 32 << 20) throw new Error('The file is larger than 32 MB.');
    if (field) return explainDump(file);
    const place = await sendFile(file);
    last.elf = file;
    await Recent.keep('application', file, place);
    if (!state.running) await inspect();
    drawChip();
    return undefined;
  });
  $('file').addEventListener('change', () => {
    useFile($('file').files[0]);
    $('file').value = '';
  });
  Recent.attach($('file'), { kind: 'application', open: ([file]) => useFile(file), report });
  addEventListener('dragover', (event) => event.preventDefault());
  addEventListener('drop', async (event) => {
    event.preventDefault();
    const [file] = await Recent.dropped(event);
    if (file && (!session || await isCapture(file) || await Zip.is(file))) openFile(file);
    else useFile(file);
  });
  tab('cost');
  drawButtons();
}
