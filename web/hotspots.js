// Draws which functions make the data cache miss. Each has a bar for the line fills of one call, or
// says why nothing was counted. Names come from an ELF file, so they are always written as text.
'use strict';
const Hotspots = {};
{
  const whole = (value) => value.toLocaleString('en');
  const make = (kind, text = '', name = '') => Object.assign(document.createElement(kind), { textContent: text, className: name });
  const reasons = {
    waiting: 'Not counted yet',
    quiet: 'Was not called while ESP Debug Lab waited',
    slow: 'One call takes longer than 3 s, or never returns',
    stopped: 'The target stopped before the call was over',
    cleared: 'The counters were cleared or saturated',
  };

  // The list with a new count of one function. Only the suspicion stays from an older one, since old
  // numbers beside a new reason would be wrong.
  Hotspots.add = (list, found) => {
    const { share, score } = list.find((one) => one.address === found.address) ?? {};
    return [...list.filter((one) => one.address !== found.address), { share, score, ...found }];
  };

  // The counted ones come first, and the largest of them on top.
  Hotspots.sort = (list) => [...list].sort((one, other) => (other.fills?.middle ?? -1) - (one.fills?.middle ?? -1) || (other.score ?? 0) - (one.score ?? 0));

  // `open` shows the code of one. A saved session has none.
  Hotspots.draw = (place, list, open) => {
    const table = make('table', '', 'hot spots');
    const head = table.createTHead().insertRow();
    const columns = [['Function'], ['Median fills/call', 'number', 'Line fills of the data cache in one call. Each is a miss that brought a line from flash or PSRAM'], ['', ''], ['Range', 'number', 'The line fills of the calls that were counted'], ['Median accesses/call', 'number', 'Accesses to the data cache in one call'], ['Attribution score', 'number', 'How well the share of the instructions in this function and below goes with the line fills, times the part it can explain, from 0 to 100']];
    for (const [text, name = '', title = ''] of columns) head.append(Object.assign(make('th', text, name), { title }));
    const body = table.createTBody();
    const most = Math.max(1, ...list.map((one) => one.fills?.middle ?? 0));
    for (const one of Hotspots.sort(list)) {
      const { name, fills, reads, score, why } = one;
      const row = body.insertRow();
      row.append(make('td', open ? '' : name));
      if (open) {
        const button = Object.assign(make('button', name), { title: 'Show its code' });
        button.addEventListener('click', () => open(one));
        row.cells[0].append(button);
      }
      if (fills) {
        const bar = make('span', '', 'bar-of');
        bar.style.width = `${100 * fills.middle / most}%`;
        row.append(make('td', whole(fills.middle), 'number'), make('td'), make('td', `${whole(fills.least)}–${whole(fills.most)}`, 'number'), make('td', whole(reads.middle), 'number'));
        row.cells[2].append(bar);
      } else row.append(Object.assign(make('td', reasons[why ?? 'waiting'], 'why'), { colSpan: 4 }));
      row.append(make('td', score === undefined ? '–' : String(Math.round(100 * score)), 'number'));
    }
    place.replaceChildren(table);
  };
}
if (typeof module !== 'undefined') module.exports = Hotspots;
