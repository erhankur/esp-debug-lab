// Draws JTAG signals clock by clock. It knows nothing about where the levels came from, and a
// level that nobody looked at is a dashed line.
'use strict';
const Signals = {};
{
  const escape = (text) => String(text).replace(/[&<>"']/g, (one) => `&#${one.charCodeAt(0)};`);
  const [ruler, band, lane] = [18, 22, 40];
  const rows = ['tck', 'tms', 'tdi', 'tdo'];
  Signals.height = ruler + 2 * band + rows.length * lane + 4;
  Signals.labels = `<div class="wave-names" aria-hidden="true">${['', 'State', 'Bits', 'TCK', 'TMS', 'TDI', 'TDO'].map((name) => `<b class="${name.toLowerCase()}">${name}</b>`).join('')}</div>`;

  // `clocks` have `tms`, `tdi`, `tdo` and the name of their `state`. `bands` name some of them.
  Signals.draw = (clocks, bands, room, scale = 1) => {
    const step = Math.max(9, room / clocks.length) * scale;
    const x = (at) => (at * step).toFixed(1);
    const width = clocks.length * step;
    const label = (from, to, y, text, kind) => {
      const space = (to - from) * step;
      const fits = text.length * 6.6 + 6 <= space ? text : '';
      return `<g class="${kind}"><title>${escape(text)}</title><rect x="${(from * step + 0.5).toFixed(1)}" y="${y + 1}" width="${(space - 1).toFixed(1)}" height="${band - 3}" rx="3"/>${fits ? `<text x="${((from + to) / 2 * step).toFixed(1)}" y="${y + 14.5}">${escape(fits)}</text>` : ''}</g>`;
    };
    let drawn = '';
    for (let at = 0; at < clocks.length; ++at) {
      const fifth = (at + 1) % 5 === 0;
      drawn += `<line class="tick${fifth ? ' strong' : ''}" x1="${x(at)}" x2="${x(at)}" y1="${ruler}" y2="${Signals.height}"/>`;
      if (fifth && at < clocks.length - 1) drawn += `<text class="number" x="${((at + 0.5) * step).toFixed(1)}" y="13">${at + 1}</text>`;
    }
    for (let from = 0, at = 1; at <= clocks.length; ++at) {
      if (at < clocks.length && clocks[at].state === clocks[from].state) continue;
      drawn += label(from, at, ruler, clocks[from].state ?? 'not known', /^Shift/.test(clocks[from].state) ? 'state shift' : 'state');
      from = at;
    }
    for (const one of bands) drawn += label(one.from, one.to, ruler + band, one.name, 'part');
    for (const [row, name] of rows.entries()) {
      const bottom = ruler + 2 * band + row * lane + 34;
      const level = (value) => bottom - (value ? 24 : 0);
      if (name === 'tck') {
        drawn += `<path class="wave tck" d="M0 ${level(0)}${clocks.map((_, at) => `H${x(at + 0.5)}V${level(1)}H${x(at + 1)}V${level(0)}`).join('')}"/>`;
        continue;
      }
      let path = '';
      let gap = '';
      let last = null;
      for (const [at, one] of clocks.entries()) {
        const value = one[name];
        if (value === null) gap += `M${x(at)} ${bottom - 12}H${x(at + 1)}`;
        else path += `${last === null ? `M${x(at)} ${level(value)}` : last === value ? '' : `V${level(value)}`}H${x(at + 1)}`;
        last = value;
      }
      drawn += `<path class="wave none" d="${gap}"/><path class="wave ${name}" d="${path}"/>`;
    }
    return `<svg width="${width.toFixed(1)}" height="${Signals.height}" data-step="${step}"><rect class="cursor" y="${ruler}" width="${step.toFixed(1)}" height="${Signals.height - ruler}"/>${drawn}</svg>`;
  };

  // The panel around the drawing, with one cursor that leads from a clock to its bit and to
  // what carried it. `source` has these functions.
  //   scene()      A message, or `sides`, `before`, `after`, `sentence`, `clocks`, `places`,
  //                `bands`, `carriers`, and the clock `start` where the cursor begins.
  //   meaning(at)  The name of the bit at a clock, and what it means each way, or null.
  //   more(at)     More rows for the reading.
  //   mark(at)     What to mark among the carriers.
  //   find(cell)   The clock that belongs to one of the carriers.
  //   side(name), move(step), moved(at)
  Signals.panel = (box, source) => {
    let wide = 1; // How far the waves are zoomed in.
    let scene = null;
    let now = 0;
    const wave = () => box.querySelector('#wave');

    function draw() {
      if (box.hidden) return;
      const found = source.scene();
      if (typeof found === 'string') {
        scene = null;
        box.innerHTML = found;
        return;
      }
      scene = found;
      const { sides, before, after, sentence, clocks, bands, carriers } = scene;
      box.innerHTML = `<div class="scan-bar">${sides.length ? `<div class="set" role="group" aria-label="Scan of this access">${sides.map(({ name, text, pressed, missing }) => `<button data-scan="${name}" aria-pressed="${pressed}"${missing ? ` disabled title="${escape(missing)}"` : ''}>${text}</button>`).join('')}</div>` : ''}<div class="set" role="group" aria-label="Other scans"><button data-scan="-1"${before ? '' : ' disabled'}>Previous scan</button><button data-scan="1"${after ? '' : ' disabled'}>Next scan</button></div><div class="set" role="group" aria-label="Size of the waves"><button data-wide="2" aria-label="Zoom in"${wide === 8 ? ' disabled' : ''}>+</button><button data-wide="0.5" aria-label="Zoom out"${wide === 1 ? ' disabled' : ''}>−</button></div></div>
<p>${sentence}</p>
<div class="scope">${Signals.labels}<div id="wave" tabindex="0" role="slider" aria-label="Clock" aria-valuemin="1" aria-valuemax="${clocks.length}"></div></div>
<div id="probe" aria-live="polite"></div>
${carriers}`;
      wave().innerHTML = Signals.draw(clocks, bands, wave().clientWidth, wide);
      probe(scene.start);
    }

    // Puts the cursor on one clock and says what it carries.
    function probe(at) {
      const { clocks } = scene;
      now = Math.min(clocks.length - 1, Math.max(0, at));
      source.moved(now);
      const one = clocks[now];
      const means = source.meaning(now);
      const level = (name) => `<b class="${name}">${name.toUpperCase()} ${one[name] ?? '?'}</b>`;
      const state = one.state ?? 'state not known';
      box.querySelector('#probe').innerHTML = `<div class="reading"><button data-clock="-1" aria-label="Clock before">−</button><b>Clock ${now + 1}</b><button data-clock="1" aria-label="Clock after">+</button>${level('tms')}${level('tdi')}${level('tdo')}<span>${state}${means ? `, ${escape(means.name)}` : ''}</span></div>
<dl class="codes"><dt class="tdi">TDI</dt><dd>${means ? escape(means.sent) : 'means nothing in this state'}</dd><dt class="tdo">TDO</dt><dd>${one.tdo === null ? 'not looked at' : means ? escape(means.back) : 'means nothing in this state'}</dd>${source.more?.(now) ?? ''}</dl>`;
      const svg = wave().querySelector('svg');
      const step = Number(svg.dataset.step);
      svg.querySelector('.cursor').setAttribute('x', now * step);
      if (now * step < wave().scrollLeft || (now + 1) * step > wave().scrollLeft + wave().clientWidth) wave().scrollLeft = now * step - wave().clientWidth / 2;
      wave().setAttribute('aria-valuenow', now + 1);
      wave().setAttribute('aria-valuetext', `Clock ${now + 1}, TMS ${one.tms}, TDI ${one.tdi}, TDO ${one.tdo ?? 'not looked at'}, ${state}`);
      for (const old of box.querySelectorAll('.cells .on')) old.classList.remove('on');
      for (const place of source.mark(now)) box.querySelector(place)?.classList.add('on');
    }

    box.addEventListener('click', (event) => {
      if (!scene) return;
      const { scan, clock, cell, wide: factor } = event.target.closest('button')?.dataset ?? {};
      if (scan === '1' || scan === '-1') source.move(Number(scan));
      else if (scan) source.side(scan);
      else if (factor) {
        wide = Math.min(8, Math.max(1, wide * Number(factor)));
        draw();
      } else if (clock) {
        probe(now + Number(clock));
        box.querySelector(`[data-clock="${clock}"]`).focus();
      } else if (cell) probe(source.find(cell));
      else if (event.target.closest('#wave svg')) {
        const svg = wave().querySelector('svg');
        probe(Math.floor((event.clientX - svg.getBoundingClientRect().left) / Number(svg.dataset.step)));
      }
    });
    box.addEventListener('keydown', (event) => {
      const move = { ArrowLeft: now - 1, ArrowRight: now + 1, Home: 0, End: Infinity }[event.key];
      if (!scene || event.target.id !== 'wave' || move === undefined) return;
      event.preventDefault();
      probe(move);
    });
    addEventListener('resize', draw);
    return { draw };
  };
}
