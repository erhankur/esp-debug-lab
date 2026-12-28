// Colours for source and assembly text. A register has the colour of its box in the list of
// registers. This file knows how text is written and not what an instruction does.
'use strict';
const Colours = {};
{
  const escape = (text) => text.replace(/[&<>"']/g, (one) => `&#${one.charCodeAt(0)};`);
  const paint = (kind, text) => (kind ? `<i class="${kind}">${escape(text)}</i>` : escape(text));

  // What the calling convention says about a register.
  Colours.kindOf = (name) => (/^a[0-7]$/.test(name) ? 'argument' : /^t[0-6]$/.test(name) ? 'temporary'
    : /^(s\d+|fp)$/.test(name) ? 'saved' : /^(zero|ra|sp|gp|tp)$/.test(name) ? 'special' : '');

  const words = new Set(('auto bool break case char class const constexpr continue default do double else enum extern false float for goto if inline int '
    + 'long namespace nullptr public private register return short signed sizeof static struct switch template true typedef union unsigned using void '
    + 'volatile while int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t size_t uintptr_t __asm__ asm __attribute__').split(' '));
  const kindOfWord = (word, assembly) => (/^\d/.test(word) ? 'literal' : assembly ? Colours.kindOf(word) : words.has(word) ? 'keyword' : '');

  Colours.instruction = (text) => {
    const [, name, rest] = /^(\S*)(.*)$/s.exec(text);
    // What objdump adds after the operands is a comment.
    const [, operands, comment] = /^(.*?)(\s(?:#|<).*)?$/s.exec(rest);
    return `<i class="mnemonic">${escape(name)}</i>${operands.split(/(\w+)/).map((part) => paint(kindOfWord(part, true), part)).join('')}${comment ? `<small>${escape(comment)}</small>` : ''}`;
  };

  // Gives one piece of HTML for each line. A comment can go over several lines.
  Colours.source = (text, name) => {
    const assembly = /\.s$/i.test(name);
    const token = assembly ? /\/\*|\/\/.*|#.*|"(?:\\.|[^"\\])*"|\.?\w+/g : /\/\*|\/\/.*|^\s*#\s*\w+|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\w+/g;
    let inside = false;
    return text.split(/\r?\n/).map((line) => {
      let html = '';
      let at = 0;
      const until = (end, kind) => {
        html += paint(kind, line.slice(at, end));
        at = end;
      };
      const comment = (from) => {
        const end = line.indexOf('*/', from);
        inside = end < 0;
        until(inside ? line.length : end + 2, 'comment');
      };
      if (inside) comment(0);
      while (at < line.length) {
        token.lastIndex = at;
        const found = token.exec(line);
        if (!found) break;
        until(found.index);
        const [word] = found;
        if (word === '/*') comment(at + 2);
        else if (word.startsWith('//') || (assembly && word.startsWith('#'))) until(line.length, 'comment');
        else until(at + word.length, /^["']/.test(word) ? 'literal' : /^\s*#/.test(word) || word.startsWith('.') ? 'keyword' : kindOfWord(word, assembly));
      }
      until(line.length);
      return html;
    });
  };
}
if (typeof module !== 'undefined') module.exports = Colours;
