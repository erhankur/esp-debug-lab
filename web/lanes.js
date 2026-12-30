// A timeline of rows that share one axis. It knows nothing about what the bars mean. The page
// gives them, and says what happens when one is chosen.
'use strict';
const Lanes = {};
{
  const escape = (text) => String(text).replace(/[&<>"']/g, (one) => `&#${one.charCodeAt(0)};`);
  const margin = (width) => (width < 700 ? 88 : 104);

  // `source` has these functions.
  //   pictures()    What to draw, one below the other. The first one is the main one, and only
  //                 its bars can be chosen. Each has a `caption` and its `rows`. A row has a
  //                 name, a height, and `bars` with `from` and `to`, or `flags` with `t`. Its
  //                 `look(one)` gives the words, the data for a click, the class and a short
  //                 name. `extra` holds bars that stay visible however narrow they are.
  //   empty()       What to say without a picture.
  //   length()      Where the axis ends.
  //   label()       The timeline in words.
  //   tick(at, step), span(size)
  //   chosen()      The stretch that is chosen, or nothing.
  //   choose(data), step(move)
  Lanes.create = (box, source, least = 50) => {
    // The part that fills the width.
    const zoom = Zoom.create(box, {
      draw,
      length: source.length,
      chosen: source.chosen,
      step: source.step,
      sides: (width) => [margin(width), 8],
      ready: () => zoom.view !== null && source.pictures().length > 0,
      choose({ target }) {
        if (Object.keys(target.dataset).length > 0) source.choose(target.dataset);
      },
    }, least);

    function draw() {
      const { view } = zoom;
      const pictures = source.pictures();
      if (pictures.length === 0 || !view) {
        box.innerHTML = source.empty?.() ?? '';
        return;
      }
      let below = 20;
      const places = pictures[0].rows.map(({ height }) => {
        const y = below;
        below += height + 4;
        return y;
      });
      const inner = below - 4; // Where the last row ends.
      const bottom = inner + 20 + (pictures.length - 1) * inner;
      box.style.height = `${bottom}px`;
      const width = box.clientWidth;
      const left = margin(width);
      const x = (at) => left + (at - view.from) / (view.to - view.from) * (width - left - 8);
      let text = `<svg role="img" aria-label="${escape(source.label())}"><defs><pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="var(--field)"/><path d="M0 0v6" stroke="var(--soft)" stroke-width="1.5"/></pattern></defs>`;
      const rough = (view.to - view.from) / Math.max(2, (width - left) / 110);
      const size = 10 ** Math.floor(Math.log10(rough));
      const step = [1, 2, 5, 10].map((one) => one * size).find((one) => one >= rough);
      for (let at = Math.ceil(view.from / step) * step; at <= view.to; at += step) {
        if (x(at) < width - 60) text += `<path class="grid" d="M${x(at).toFixed(1)} 18V${bottom - 20}"/><text class="tick" x="${(x(at) + 3).toFixed(1)}" y="13">${escape(source.tick(at, step, view.to))}</text>`;
      }
      for (const [index, picture] of pictures.entries()) {
        const drawn = drawOne(picture, places, index * inner, left, width, x, index === 0);
        text += index === 0 ? drawn : `<g class="second">${drawn}</g>`;
      }
      box.innerHTML = `${text}</svg>`;
    }

    function drawOne({ rows, caption }, places, down, left, width, x, main) {
      const { view } = zoom;
      const right = width - 8;
      const end = places.at(-1) + rows.at(-1).height + down;
      let text = '';
      const label = (name, from, to, middle) => {
        const room = Math.floor((to - from - 10) / 6.6);
        return room < 3 ? '' : `<text x="${(from + 5).toFixed(1)}" y="${middle + 4}" pointer-events="none">${escape(name.length > room ? `${name.slice(0, room - 1)}…` : name)}</text>`;
      };
      for (const [index, { name, height, bars, flags, look, extra = [] }] of rows.entries()) {
        const top = places[index] + down;
        text += `<text class="lane-name" x="10" y="${top + height / 2 + 4}">${escape(name)}</text><rect class="track" x="${left}" y="${top}" width="${Math.max(0, right - left)}" height="${height}"/>`;
        if (flags) {
          const inside = flags.filter((one) => one.t >= view.from && one.t <= view.to);
          for (const [at, one] of inside.entries()) {
            const [words, data, type, chosen] = look(one);
            const place = Math.min(x(one.t), right - 3);
            const next = at + 1 < inside.length ? x(inside[at + 1].t) : right;
            const last = place > right - 60;
            text += `<rect class="flag ${type}${main && chosen ? ' chosen' : ''}" x="${place.toFixed(1)}" y="${top}" width="3" height="${height}"/><path class="flag-line ${type}" d="M${place.toFixed(1)} ${top}V${end}"/><rect class="grab" x="${last ? place - 12 : place}" y="${top}" width="${last ? 15 : Math.max(3, Math.min(next - place, 160)).toFixed(1)}" height="${height}" ${main ? data : ''}><title>${escape(words)}</title></rect>${label(words, place, next, top + height / 2)}`;
          }
          continue;
        }
        // The first bar that ends inside the view.
        let low = 0;
        for (let high = bars.length; low < high;) {
          const middle = low + high >> 1;
          if (bars[middle].to < view.from) low = middle + 1;
          else high = middle;
        }
        // Bars that are too narrow to be told apart become one. The longest gives its colour
        // and is the one that a click chooses.
        let run = null;
        const finish = () => {
          if (!run) return;
          const [words, data, type, short = words] = look(run.one);
          const [a, b] = [Math.max(left, run.a), Math.min(right, run.b)];
          text += `<rect class="${type}" x="${a.toFixed(1)}" y="${top}" width="${Math.max(0.7, b - a).toFixed(1)}" height="${height}" ${b - a > 6 && height > 16 ? 'rx="3" ' : ''}${main ? data : ''}><title>${escape(run.count > 1 ? `${run.count.toLocaleString('en-US')} bars, zoom in to see each` : `${words}, ${source.span(run.one.to - run.one.from)}`)}</title></rect>${height > 16 && run.count === 1 ? label(short, a, b, top + height / 2) : ''}`;
          run = null;
        };
        for (let at = low; at < bars.length && bars[at].from <= view.to; ++at) {
          const one = bars[at];
          const [a, b] = [x(one.from), x(one.to)];
          if (run && b - a < 1.5 && a - run.b < 0.7 && run.b - run.a < 4) {
            run.b = Math.max(run.b, b);
            ++run.count;
            if (one.to - one.from > run.one.to - run.one.from) run.one = one;
            continue;
          }
          finish();
          run = { a, b, one, count: 1 };
        }
        finish();
        for (const { from, to, type, data = 'pointer-events="none"', tip } of extra) {
          if (to < view.from || from > view.to) continue;
          const a = Math.max(left, Math.min(x(from), right - 3));
          text += `<rect class="${type}" x="${a.toFixed(1)}" y="${top}" width="${Math.max(3, Math.min(right, x(to)) - a).toFixed(1)}" height="${height}" ${data}>${tip ? `<title>${escape(tip)}</title>` : ''}</rect>`;
        }
      }
      return `${text}<text class="tick" x="${left + 2}" y="${end + 14}">${escape(caption)}</text>`;
    }

    // Moves the view so that a stretch is in it.
    function reveal(from, to) {
      const { view } = zoom;
      const size = view.to - view.from;
      if (from >= view.from && to <= view.to) return;
      const start = Math.max(0, (from + to) / 2 - size / 2);
      zoom.view = { from: start, to: start + size };
    }

    return { draw, reveal, all: zoom.all, press: zoom.press };
  };
}
