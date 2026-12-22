import { kitPanel } from './workbench/kit-panel';

const lifetime = new AbortController();
const panel = kitPanel(document, lifetime.signal, 'cloud');
panel.root.open = true;
document.querySelector('[data-cloud-catalog]')!.replaceChildren(panel.root);
window.addEventListener('pagehide', event => {
  if (event.persisted) panel.reset();
  else lifetime.abort();
});
