// Marks the few lines that matter in what esp-coredump, esp-idf-panic-decoder and esp-riscv-trace
// print. The text itself stays as it is, so it can be copied, and most lines get no colour.
'use strict';
const ToolText = {};
{
  const { escape } = typeof DebugWords === 'undefined' ? require('./debug-words.js') : DebugWords;
  const rules = [
    // Where the app crashed, and why.
    ['fault', /^Crash: |^ +in \S.* at \S+:\d+$|^ +in 0x[0-9a-f]+$|^ +stack (?!ok\b)|^ +> \d+ \||^ +=> 0x|^CRASH |^ +(At|Cause) {2,}|^(> )?#0 |^>\d+ |^(0x[0-9a-f]+ +\d+)? *!! |^--- trap .*async=0\b/],
    ['interrupt', /^(0x[0-9a-f]+ +\d+)? *interrupt \d+ in |^--- trap /],
    ['quiet', /^#(?!\d)|-- gap |^--- (gap|sync) |^ +\.\.\. .*earlier steps/],
    ['title', /^\S.*\s─{3,}$|^(Called from|Findings|Warnings|Disassembly around|Execution before the crash)\b.*:$/],
  ];
  // The functions the app called last. Those of the trace itself, which stop it, do not count.
  const call = /^0x[0-9a-f]+ +\d+ +(?![}<!])\S.*?\(\)/;
  const own = /\/(esp_riscv_trace\/|riscv_trace_ll\.h)/;
  const line = (text) => {
    const kind = rules.find(([, rule]) => rule.test(text))?.[0];
    if (kind) return `<span class="tool-${kind}">${escape(text)}</span>`;
    // A finding can take many lines, so only its label is marked.
    const found = /^( +)(\[(?:confirmed|found)\])(.*)$/.exec(text);
    return found ? `${found[1]}<span class="tool-found">${found[2]}</span>${escape(found[3])}` : escape(text);
  };
  ToolText.paint = (text) => text.split('\n').map(line).join('\n');
  ToolText.calls = (text) => {
    const lines = text.split('\n');
    const last = new Set(lines.flatMap((one, at) => (call.test(one) && !own.test(one) ? [at] : [])).slice(-5));
    return lines.map((one, at) => (last.has(at) ? `<span class="tool-call">${escape(one)}</span>` : line(one))).join('\n');
  };
}
if (typeof module !== 'undefined') module.exports = ToolText;
