// Lists the files that were opened before, when an open button is pressed. The browser keeps
// a reference to each file and its name, never its content, and asks the reader before it
// reads one again. A browser without such references opens its usual file window.
'use strict';
const Recent = {};
{
  const most = 8; // Files of one kind.
  const handles = new WeakMap(); // From a file to its reference.
  const able = typeof window !== 'undefined' && 'showOpenFilePicker' in window && 'indexedDB' in window;
  const escape = (text) => String(text).replace(/[&<>"']/g, (one) => `&#${one.charCodeAt(0)};`);

  const answer = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  let opened = null;
  const store = async (mode) => {
    if (!opened) {
      const request = indexedDB.open('esp-debug-lab', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('recent', { keyPath: 'id', autoIncrement: true });
      opened = answer(request);
      opened.catch(() => { opened = null; });
    }
    return (await opened).transaction('recent', mode).objectStore('recent');
  };
  // The newest first. A browser that keeps nothing, as in a private window, gives none.
  const list = async (kind) => {
    try {
      return (await answer((await store('readonly')).getAll())).filter((one) => one.kind === kind).sort((one, other) => other.time - one.time);
    } catch {
      return [];
    }
  };
  const forget = async (ids) => {
    const place = await store('readwrite');
    await Promise.all(ids.map((id) => answer(place.delete(id))));
  };

  // Called after a file was opened well. A file without a reference cannot be kept. The browser does
  // not tell the folder of a file, so `place` is its full path only where the server found it.
  Recent.keep = async (kind, file, place = null) => {
    const handle = handles.get(file);
    if (!handle) return;
    try {
      const old = [];
      const others = [];
      for (const one of await list(kind)) (await one.handle.isSameEntry(handle) ? old : others).push(one.id);
      await forget([...old, ...others.slice(most - 1)]);
      await answer((await store('readwrite')).add({ kind, handle, name: file.name, size: file.size, time: Date.now(), place }));
    } catch {
      // The file is open. Only the list does not know it.
    }
  };

  const fileOf = async (handle) => {
    const file = await handle.getFile();
    handles.set(file, handle);
    return file;
  };

  // The dropped files. Their references can only be asked for during the event itself.
  Recent.dropped = ({ dataTransfer }) => {
    const files = [...dataTransfer.files];
    const waiting = able ? [...dataTransfer.items].filter((one) => one.kind === 'file').map((one) => one.getAsFileSystemHandle?.().catch(() => null)) : [];
    return Promise.all(waiting).then((found) => {
      if (found.length === files.length) files.forEach((file, index) => { if (found[index]?.kind === 'file') handles.set(file, found[index]); });
      return files;
    });
  };

  // An ELF file from before the server looked for its folder has no `place` at all.
  const folder = ({ kind, place }) => place ?? (kind === 'application' && place === undefined ? 'Open it once more to see its folder here.' : '');

  const size = (bytes) => (bytes < 1024 ? `${bytes} bytes` : bytes < 1 << 20 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1 << 20)).toFixed(1)} MB`);
  const when = (time) => {
    const date = new Date(time);
    const today = date.toDateString() === new Date().toDateString();
    return `${today ? 'today' : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
  };

  // Gives a file input its list. `open` gets the chosen files, and `report` an error.
  Recent.attach = (input, { kind, types, open, report }) => {
    if (!able) return;
    const button = input.closest('label');
    const menu = document.createElement('div');
    menu.className = 'recent';
    menu.popover = 'auto';
    menu.setAttribute('role', 'group');
    menu.setAttribute('aria-label', 'Open a file');
    document.body.append(menu);
    let files = [];

    async function browse() {
      let chosen;
      try {
        chosen = await showOpenFilePicker({ id: kind, multiple: input.multiple, types });
      } catch (error) {
        if (error.name === 'AbortError') return;
        throw error;
      }
      open(await Promise.all(chosen.map(fileOf)));
    }

    async function again({ id, handle, name }) {
      if (await handle.queryPermission({ mode: 'read' }) !== 'granted' && await handle.requestPermission({ mode: 'read' }) !== 'granted') {
        throw new Error(`The browser may not read ${name}. Choose it again and allow it.`);
      }
      let file;
      try {
        file = await fileOf(handle);
      } catch (error) {
        if (error.name !== 'NotFoundError') throw new Error(`${name} could not be read. ${error.message}`);
        await forget([id]);
        throw new Error(`${name} is no longer where it was, so it was taken off the list.`);
      }
      open([file]);
    }

    function show() {
      menu.innerHTML = `<button data-browse>Choose a file…</button><h2>Opened before</h2>${files.map((one, index) => `<button data-recent="${index}"><b>${escape(one.name)}</b><small>${size(one.size)}, ${when(one.time)}</small>${folder(one) ? `<span class="place">${escape(folder(one))}</span>` : ''}</button>`).join('')}<button data-forget class="quiet">Clear this list</button>`;
      menu.showPopover();
      const place = button.getBoundingClientRect();
      const [width, height] = [menu.offsetWidth, menu.offsetHeight];
      menu.style.left = `${Math.max(8, Math.min(place.left, innerWidth - width - 8))}px`;
      menu.style.top = `${Math.max(8, Math.min(place.bottom + 6, innerHeight - height - 8))}px`;
      menu.querySelector('[data-recent]').focus();
    }

    input.addEventListener('click', async (event) => {
      event.preventDefault();
      try {
        files = await list(kind);
        if (files.length > 0) show();
        else await browse();
      } catch (error) {
        report(error);
      }
    });
    menu.addEventListener('click', async (event) => {
      const chosen = event.target.closest('button');
      if (!chosen) return;
      menu.hidePopover();
      try {
        if (chosen.dataset.recent !== undefined) await again(files[chosen.dataset.recent]);
        else if (chosen.dataset.browse !== undefined) await browse();
        else await forget(files.map((one) => one.id));
      } catch (error) {
        report(error);
      }
    });
    menu.addEventListener('keydown', (event) => {
      // The keys of the page, such as S for a step, must not work from here.
      event.stopPropagation();
      const all = [...menu.querySelectorAll('button')];
      const at = all.indexOf(document.activeElement);
      const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      all[(next + all.length) % all.length].focus();
    });
  };
}
