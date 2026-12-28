// Sends what the page asks of the server, with the key that the server wants for everything that
// touches a chip. The key comes with the link that the server prints, and stays in this browser.
'use strict';
const LabKey = {};
{
  const name = 'esp-debug-lab-key';
  // A link with a key can also be opened in a tab that shows the page already.
  function take() {
    const [, key] = /^#key=([\w-]+)$/.exec(location.hash) ?? [];
    if (!key) return;
    localStorage.setItem(name, key);
    // The key does not stay in the address, where a screenshot or a copied link would show it.
    history.replaceState(null, '', location.pathname + location.search);
  }
  take();
  addEventListener('hashchange', take);
  LabKey.post = (path, body, more) => fetch(path, { method: 'POST', body, headers: { 'x-lab-key': localStorage.getItem(name) ?? '' }, ...more });
}
