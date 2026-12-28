// Draws what explain.js finds in the lines of a log.
'use strict';
const ExplainView = {};
{
  const { escape } = DebugWords;
  let book = null;
  let find = null;
  let config = null;
  const heard = new WeakSet(); // The elements whose clicks are heard.
  const drawn = new Map(); // The lines behind each element, to draw it again with an sdkconfig.

  const links = ({ issues = [], links: more = [] }) => [
    ...issues.map((number) => [`Issue ${number}`, book.source + number]),
    ...more.map((url) => [url.includes('docs.espressif.com') ? 'ESP-IDF guide' : url.includes('/wiki/') ? 'Troubleshooting page' : url.split('/').at(-1), url]),
  ].map(([name, url]) => `<a href="${escape(url)}" target="_blank" rel="noreferrer">${escape(name)}</a>`).join(' ');
  const part = (title, text) => (text ? `<h4>${title}</h4><p>${escape(text)}</p>` : '');

  const jump = (at, words) => `<button data-reason="${at}">${escape(words)}</button>`;
  const source = (origin) => (origin ? `<div>${origin.code ? `<p>${escape(explain.code(origin))}</p>` : ''}<small>${escape(explain.place(origin))}${origin.link ? ` <a href="${escape(origin.link)}" target="_blank" rel="noreferrer">Source</a>` : ''}</small></div>` : '');

  function draw({ problem, headline, steps, brief, origin, at, also, harmless, causes }, open, lines) {
    const line = harmless ? jump(at, lines[at].trim()) : `<ul class="steps">${steps.map((one) => `<li class="good">${jump(one.at, one.text)}</li>`).join('')}<li class="bad">${jump(at, lines[at].trim())}${source(origin)}</li></ul>`;
    const body = harmless ? `<p>${escape(problem.harmless)}</p>`
      : `<p>${escape(problem.means)}</p>${causes.length ? `<h4>Possible causes</h4><ol>${causes.map((one) => `<li><b>${escape(one.cause)}</b> ${escape(one.try)} <small>${links(one)}</small>${one.setting ? `<p class="${one.fits ? 'fits' : 'against'}">${escape(one.setting)}</p>` : ''}</li>`).join('')}</ol>` : ''}${part('To find out more', problem.check)}${part('Until then', problem.around)}`;
    const after = also.length ? `<small>${also.length} more ${also.length === 1 ? 'line follows' : 'lines follow'} from this.</small>` : '';
    const more = brief && !harmless ? `<small>${escape(explain.brief)}</small>` : '';
    return `<details class="reason${harmless ? ' minor' : ''}"${open ? ' open' : ''}><summary>${escape(headline)}${harmless ? ' <small>can be ignored</small>' : ''}</summary>${line}${after} ${more}${body}</details>`;
  }

  // What no entry explains still has its place in the source.
  function drawOthers(others, open) {
    return others.length === 0 ? '' : `<details class="reason minor"${open ? ' open' : ''}><summary>Other errors and warnings <small>${others.length}</small></summary><ul class="steps">${
      others.slice(0, 100).map(({ at, origin, text, times }) => `<li>${jump(at, text)}${times > 1 ? `<small>${times} times</small> ` : ''}${source(origin)}</li>`).join('')}</ul></details>`;
  }

  // What the hardware trace of such an app can do here.
  const traces = {
    openocd: 'The Instruction trace tab can record this app.',
    app: 'This app records its trace itself. The Instruction trace tab can read it after a crash.',
    alone: 'OpenOCD cannot record a hardware trace of this app. That needs CONFIG_ESP_RISCV_TRACE_OPENOCD.',
    off: 'This app has no hardware trace. That needs CONFIG_ESP_RISCV_TRACE_ENABLE and CONFIG_ESP_RISCV_TRACE_OPENOCD.',
  };

  // The settings of the project, which the reader can add.
  function drawConfig(notes) {
    const has = config && [config.target, config.flashSize && `${config.flashSize} of flash`, config.flashMode, config.octal === 'on' && 'octal flash', config.partitionTable && `partition table at ${config.partitionTable}`, config.secure, config.sleep && 'automatic light sleep'].filter(Boolean).join(', ');
    return `<div class="config">${config ? `<b>sdkconfig</b> ${escape(has)} <button data-config="remove">Remove</button>` : '<label class="file small">Add your sdkconfig<input type="file"></label>'}
      <small>${config ? 'It tells what was built, which need not be what is on the chip.' : 'It stays in this browser. Only the settings for the chip and its cores, flash, partition table, security, memory protection, sleep and hardware trace are read.'}</small>${config?.trace ? `<p>${traces[config.trace]}</p>` : ''}${
      notes.map(({ text, fits }) => `<p class="${fits === undefined ? '' : fits ? 'fits' : 'against'}">${escape(text)}</p>`).join('')}</div>`;
  }
  function listen(element) {
    const again = () => Promise.all([...drawn].map(([one, lines]) => ExplainView.fill(one, lines)));
    element.addEventListener('change', async (event) => {
      const [file] = event.target.files ?? [];
      if (!file) return;
      let problem = '';
      try {
        if (file.size > 4 << 20) throw new Error('This file is too large for an sdkconfig.');
        config = readSdkconfig(await file.text());
      } catch (error) {
        problem = error.message;
      }
      await again();
      if (problem) element.querySelector('.config')?.insertAdjacentHTML('beforeend', `<p class="against" role="alert">${escape(problem)}</p>`);
    });
    element.addEventListener('click', (event) => {
      if (event.target.dataset.config !== 'remove') return;
      config = null;
      again();
    });
  }
  // Another log can belong to another project.
  ExplainView.forget = () => { config = null; };

  // Empties the element, and a drawing that still waits does not come.
  ExplainView.clear = (element) => {
    drawn.delete(element);
    element.innerHTML = '';
  };

  // Fills the element and gives the number of problems that matter. The first of them is open.
  // It gives null if other lines came for the element while it waited.
  ExplainView.fill = async (element, lines) => {
    drawn.set(element, lines);
    try {
      const load = async (name) => (await fetch(name)).json();
      if (!book) {
        const [one, other] = await Promise.all([load('problems.json'), load('messages.json')]);
        find = Messages(other);
        book = one;
      }
    } catch {
      element.textContent = 'The explanations could not be loaded.';
      return 0;
    }
    if (drawn.get(element) !== lines) return null;
    if (!heard.has(element)) listen(element);
    heard.add(element);
    const { problems, others, notes } = explain(lines, book, find, config);
    const first = problems.find((one) => !one.harmless);
    const nothing = problems.length + others.length ? '' : '<p>OpenOCD has printed no error that is known here.</p>';
    element.innerHTML = drawConfig(notes) + nothing + problems.map((one) => draw(one, one === first, lines)).join('') + drawOthers(others, !first && others.length > 0);
    return problems.filter((one) => !one.harmless).length;
  };
}
