// Draws the registers of a halted hart and the code around its pc.
'use strict';
const DebugHart = {};
{
  const { escape, hex } = DebugWords;
  const special = /^m|^pc$|^dcsr$/;

  // `marks` gives a register a class and a title of its own, if it needs one.
  DebugHart.registers = (registers, marks) => {
    const box = ({ name, value }) => {
      const { kind = '', title = '' } = marks(name, value) ?? {};
      return `<div class="register ${/^(fp|s0)$/.test(name) ? 'saved' : Colours.kindOf(name)}"${title ? ` title="${escape(title)}"` : ''}><span>${/^(fp|s0)$/.test(name) ? 's0/fp' : escape(name)}</span><button class="value ${kind || (value === 0 ? 'zero' : '')}" data-register="${escape(name)}"${value === null ? ' disabled' : ` title="${title || 'Change this value'}"`}>${value === null ? 'not readable' : hex(value)}</button></div>`;
    };
    return [true, false].map((wanted) => `<div class="boxes">${registers.filter((one) => special.test(one.name) === wanted).map(box).join('')}</div>`).join('');
  };

  // One function, with each source line above the instructions that came from it. Lines that
  // gave no instruction are shown too if they stand just before, such as a comment. `points`
  // has the addresses with a breakpoint. With it, the edge of a line sets and removes one.
  DebugHart.code = ({ name, code, sources }, pc, points) => {
    const edge = (one) => {
      const set = points?.has(one?.address);
      return points && one?.word ? `<button class="dot${set ? ' set' : ''}" tabindex="-1" data-point="${one.address}" data-size="${one.word.length / 2}" aria-pressed="${set}" aria-label="Breakpoint at ${hex(one.address)}" title="${set ? 'Remove the breakpoint' : 'Set a breakpoint'}"></button>` : '<span class="dot"></span>';
    };
    const painted = new Map(sources.filter((one) => one.text).map((one) => [one.file, Colours.source(one.text, one.name)]));
    const names = new Map(sources.map((one) => [one.file, one.name]));
    const main = code.find((one) => one.file)?.file;
    const here = code.findLastIndex((one) => one.address <= pc);
    let begin = here;
    while (begin > 0 && code[begin - 1].line === code[here].line && code[begin - 1].file === code[here].file) --begin;
    const last = new Map(); // The line of each file that was shown last.
    let before = null;
    let rows = '';
    for (const [index, one] of code.entries()) {
      const lines = painted.get(one.file);
      if (lines?.[one.line - 1] !== undefined && (one.file !== before?.file || one.line !== before.line)) {
        const old = last.get(one.file) ?? one.line;
        for (let line = one.line > old && one.line - old <= 4 ? old + 1 : one.line; line <= one.line; ++line) {
          rows += `<div class="row source${line === one.line && index === begin ? ' here' : ''}">${edge(line === one.line ? one : null)}<span class="number line">${line}</span><span>${lines[line - 1]}${one.file !== main && line === one.line ? ` <small>${escape(names.get(one.file))}</small>` : ''}</span></div>`;
        }
        last.set(one.file, one.line);
      }
      before = one;
      rows += `<div class="row code${one.address === pc ? ' now' : ''}">${edge(one)}<span class="number">${one.address.toString(16)}</span><span>${Colours.instruction(one.text)}</span></div>`;
    }
    const problems = sources.filter((one) => one.problem).map((one) => ` ${escape(one.name)} is not shown. ${escape(one.problem)}`).join('');
    return `<p>${escape(name)}${main ? `, ${escape(names.get(main))}` : ''}.${sources.length === 0 ? ' The ELF file does not say from which source lines this came.' : problems}</p>${rows}`;
  };

  // The line of the pc in the middle. A hidden pane has no height, so this comes after it is shown.
  DebugHart.centre = (pane) => {
    const now = pane.querySelector('.now');
    if (now) pane.scrollTop = now.offsetTop - pane.clientHeight / 2;
  };
}
