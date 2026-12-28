// Names the instructions that a debugger writes into the program buffer. The words come from
// what was recorded, and objdump on the server reads them.
'use strict';
const ProgramBuffer = {};
{
  const texts = new Map(); // The instruction of each word, or null if there is no name for it.
  const most = 1000; // Words in one question to the server.

  // Asks for the words that were not seen before. Without an answer they stay numbers.
  ProgramBuffer.learn = async (items) => {
    const missing = new Set();
    let last = null;
    for (const { program } of items) {
      if (!program || program === last) continue;
      last = program;
      for (const word of program) if (word !== null && word !== undefined && !texts.has(word)) missing.add(word);
    }
    const words = [...missing];
    for (let at = 0; at < words.length; at += most) {
      const part = words.slice(at, at + most);
      try {
        const response = await fetch('/api/instructions', { method: 'POST', body: JSON.stringify({ words: part }) });
        if (!response.ok) return;
        const answer = await response.json();
        part.forEach((word, index) => texts.set(word, answer.texts[index]));
      } catch {
        return;
      }
    }
  };

  // The words with their instructions. A long instruction can begin in the upper half of a
  // word. From there on nothing is named, since each half could be read in two ways.
  ProgramBuffer.read = (words, known = texts) => {
    let sure = true;
    return Array.from(words, (word) => {
      if (word === null || word === undefined) {
        sure = false;
        return { word: null, text: null };
      }
      if ((word & 3) !== 3 && (word >>> 16 & 3) === 3) sure = false;
      return { word, text: sure ? known.get(word) ?? null : null };
    });
  };
  ProgramBuffer.textAt = (words, at) => ProgramBuffer.read(words)[at]?.text ?? null;

  // Only what the hart can reach. After an ebreak it is back in the hands of the debugger.
  const ends = (text) => /(^|; )ebreak$/.test(text ?? '');
  ProgramBuffer.reached = (words, known) => {
    const all = ProgramBuffer.read(words, known);
    const end = all.findIndex((one) => ends(one.text));
    return end < 0 ? all : all.slice(0, end + 1);
  };

  // The first instruction for the name of a step, or nothing if it is not known.
  ProgramBuffer.brief = (words, known) => {
    const all = ProgramBuffer.reached(words, known);
    if (!all[0]?.text) return '';
    const every = all.flatMap((one) => one.text?.split('; ') ?? ['?']).filter((one) => one !== 'ebreak');
    return every.length === 0 ? 'ebreak' : `${every[0]}${every.length > 1 ? '; …' : ''}`;
  };

  // The programs that a step ran and how each ended. The same one can run many times.
  const outcomes = {
    0: 'It ran to its end.', 1: 'The debug module was still busy, so it did not run.', 2: 'The debug module does not support this command.',
    3: 'It stopped with an exception.', 4: 'The hart was not in the right state, so it did not run.', 5: 'It ended with a bus error.', 7: 'It failed for another reason.',
  };
  ProgramBuffer.runs = (items) => {
    const runs = new Map();
    let open = null;
    const close = () => {
      if (!open) return;
      const key = `${open.program.join()} ${open.error}`;
      if (runs.has(key)) ++runs.get(key).count;
      else runs.set(key, { ...open, count: 1 });
      open = null;
    };
    for (const item of items) {
      if (item.k !== 'access') continue;
      if (item.register === 'command' && item.write) {
        close();
        if (item.program) open = { program: item.program, error: null };
      } else if (open && item.register === 'abstractcs' && !item.write && item.answer?.op === 0 && !(item.answer.data >>> 12 & 1)) {
        open.error = item.answer.data >>> 8 & 7;
        close();
      }
    }
    close();
    return [...runs.values()].map((one) => ({ ...one, outcome: one.error === null ? 'OpenOCD did not look how it ended.' : outcomes[one.error] ?? 'It failed.' }));
  };

  ProgramBuffer.table = (words) => {
    const { escape, hex } = DebugWords;
    const rows = ProgramBuffer.reached(words);
    const list = rows.map(({ word, text }, at) => `<dt>progbuf${at}</dt><dd>${text ? `<code>${escape(text)}</code>` : `<span>${word === null ? 'not written in this recording' : 'no name for this'}</span>`} ${word === null ? '' : `<small>${hex(word)}</small>`}${ends(text) ? ' <small>back to the debugger</small>' : ''}</dd>`).join('');
    const open = rows.every((one) => one.text) && !ends(rows.at(-1)?.text);
    return `<dl class="program-buffer">${list}</dl>${rows.length === 0 ? '<p class="note">Nothing was written there in this recording, so the program is not known.</p>' : open ? '<p class="note">No ebreak was written after this. A debug module can go back to the debugger by itself after the last word. The bit impebreak of dmstatus says so.</p>' : ''}`;
  };
}
if (typeof module !== 'undefined') module.exports = ProgramBuffer;
