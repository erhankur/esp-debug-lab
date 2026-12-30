// Draws where the instructions of an app went, from the samples of its hardware trace. The hot lines
// are a table, and the flame graph shows the calls above them. Names come from an ELF file, so
// they are always written as text.
'use strict';
const Profile = {};
{
  const share = (part, all) => `${(100 * part / all).toFixed(1)}%`;
  const whole = (value) => value.toLocaleString('en');
  const make = (kind, text = '', name = '') => Object.assign(document.createElement(kind), { textContent: text, className: name });
  Object.assign(Profile, { share, whole });

  // The samples of a speedscope file as one tree. Each place counts the instructions below it too.
  Profile.tree = ({ shared: { frames }, profiles }) => {
    const root = { name: 'all', count: 0, parent: null, below: new Map() };
    for (const { samples, weights } of profiles) {
      for (const [index, stack] of samples.entries()) {
        let at = root;
        at.count += weights[index];
        for (const frame of stack) {
          const { name } = frames[frame];
          if (!at.below.has(name)) at.below.set(name, { name, count: 0, parent: at, below: new Map() });
          at = at.below.get(name);
          at.count += weights[index];
        }
      }
    }
    return root;
  };

  // What a place ran itself, without the functions it called and the interrupts that came meanwhile.
  // The hot lines count only this.
  Profile.itself = ({ count, below }) => count - [...below.values()].reduce((sum, one) => sum + one.count, 0);

  // The places that are drawn if `chosen` takes the whole width, each with its row, its start and its
  // width as parts of one. The callers of the chosen one stay above it. Narrow ones are left out.
  Profile.layout = (chosen, least = 0.002) => {
    const above = [];
    for (let one = chosen.parent; one; one = one.parent) above.unshift(one);
    const all = above.map((node, row) => ({ node, row, from: 0, width: 1 }));
    const add = (node, row, from) => {
      all.push({ node, row, from, width: node.count / chosen.count });
      let at = from;
      for (const one of [...node.below.values()].sort((a, b) => b.count - a.count)) {
        const width = one.count / chosen.count;
        if (width >= least) add(one, row + 1, at);
        at += width;
      }
    };
    add(chosen, above.length, 0);
    return all;
  };

  Profile.flame = (place, tree) => {
    const said = make('p', '', 'readout');
    const graph = make('div', '', 'flame');
    const tell = (node) => {
      const { name, count, parent } = node;
      const own = parent ? ` inclusive, ${share(Profile.itself(node), tree.count)} self` : '';
      said.replaceChildren(make('b', share(count, tree.count)), ` ${name}${own}, ${whole(count)} instructions${parent?.parent ? `, caller ${parent.name}` : ''}`);
    };
    const draw = (chosen) => {
      const all = Profile.layout(chosen);
      graph.style.height = `${(1 + all.reduce((most, { row }) => Math.max(most, row), 0)) * 24}px`;
      // A deep profile has more bars than one call can take.
      const bars = document.createDocumentFragment();
      for (const { node, row, from, width } of all) {
        const bar = make('button', node.name, node === chosen ? 'chosen' : '');
        bar.style.setProperty('--deep', `${Math.min(row, 4) * 25}%`);
        Object.assign(bar.style, { top: `${row * 24}px`, left: `${from * 100}%`, width: `calc(${width * 100}% - 2px)` });
        bar.setAttribute('aria-label', `${node.name}, ${share(node.count, tree.count)}`);
        for (const event of ['pointerenter', 'focus']) bar.addEventListener(event, () => tell(node));
        bar.addEventListener('click', () => {
          draw(node);
          graph.querySelector('.chosen').focus();
        });
        bars.append(bar);
      }
      graph.replaceChildren(bars);
      tell(chosen);
    };
    place.replaceChildren(said, graph);
    draw(tree);
  };

  Profile.lines = (place, { total, lines }) => {
    const table = make('table', '', 'hot');
    const head = table.createTHead().insertRow();
    for (const text of ['Share', '', 'Instructions', 'Function', 'Line']) head.append(make('th', text, /^(Share|Instructions)$/.test(text) ? 'number' : ''));
    const body = table.createTBody();
    for (const { function: name, file, line, count } of lines) {
      const row = body.insertRow();
      const bar = make('span', '', 'bar-of');
      bar.style.width = `${100 * count / lines[0].count}%`;
      row.append(make('td', share(count, total), 'number'), make('td'), make('td', whole(count), 'number'), make('td', name),
        Object.assign(make('td', file ? `${file.split('/').at(-1)}${line ? `:${line}` : ''}` : 'not known'), { title: file ?? '' }));
      row.cells[1].append(bar);
    }
    place.replaceChildren(table);
  };
}
if (typeof module !== 'undefined') module.exports = Profile;
