import { kitCatalog, type Kit } from './kits.js';

/** Read-only browser. No stored origin, operator credential or package activation. */
export function kitPanel(doc: Document, lifetime: AbortSignal) {
  function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', key?: string) {
    const element = doc.createElement(tag);
    element.textContent = text;
    if (key) element.dataset.kits = key;
    return element;
  }
  function button(text: string, key: string) {
    const element = node('button', text, key); element.type = 'button'; return element;
  }
  const root = node('details', '', 'panel'); root.className = 'market-featured';
  const label = node('label', 'Registry origin (HTTPS or HTTP 127.0.0.1)');
  const input = node('input', '', 'origin'); input.type = 'url'; input.autocomplete = 'off';
  input.placeholder = 'https://operator.example'; label.append(input);
  const actions = node('div'); actions.className = 'market-featured-actions';
  const connect = button('Find kits / refresh', 'connect');
  const disconnect = button('Disconnect', 'disconnect');
  actions.append(connect, disconnect);
  const status = node('p', '', 'status'); status.setAttribute('role', 'status');
  const list = node('div', '', 'list');
  const detail = node('div', '', 'detail');
  root.append(node('summary', 'Provider kits'),
    node('p', 'Compare complete kits by target and contract. Select a version to check its files before downloading. No sign-in, installation or execution.'),
    label, actions, status, list, detail);
  let session: AbortController | undefined;
  let selection: AbortController | undefined;
  function reset() {
    session?.abort(); selection?.abort(); session = selection = undefined;
    list.replaceChildren(); detail.replaceChildren(); status.textContent = 'Disconnected.';
  }
  input.addEventListener('input', reset, {signal: lifetime});
  disconnect.addEventListener('click', reset, {signal: lifetime});
  lifetime.addEventListener('abort', reset, {once:true});
  connect.addEventListener('click', async () => {
    reset();
    const origin = input.value;
    session = new AbortController();
    const {signal} = session;
    const current = () => !signal.aborted && input.value === origin;
    status.textContent = 'Reading kit catalog…';
    try {
      const catalog = await kitCatalog(origin, signal);
      if (!current()) return;
      status.textContent = catalog.kits.length ? `Available from ${catalog.origin} at ${new Date().toLocaleTimeString()}. Refresh to check for withdrawals.` : 'No kits selected by this operator.';
      for (const kit of catalog.kits) {
        const open = button(`${kit.name} · ${kit.version} — ${kit.target} · ${kit.contract}`, 'open');
        open.addEventListener('click', () => void select(kit), {signal}); list.append(open);
      }
      async function select(kit: Kit) {
        if (!current()) return;
        selection?.abort(); selection = new AbortController();
        const view = selection.signal;
        detail.replaceChildren(); status.textContent = 'Checking package, manifest and file hashes…';
        try {
          const result = await catalog.verify(kit, view);
          if (!current() || view.aborted) return;
          const info = node('dl');
          for (const [name, value] of [['Target',kit.target], ['Contract',kit.contract], ['Providers',result.providers.join(' / ')],
            ['Package SHA-256',kit.packageSha256], ['Manifest SHA-256',kit.manifestSha256]] as const) {
            info.append(node('dt',name), node('dd',value));
          }
          const download = button(`Download kit · ${kit.sizeBytes.toLocaleString()} bytes`, 'download');
          download.addEventListener('click', () => {
            if (!current() || view.aborted) return;
            const url = URL.createObjectURL(new Blob([result.bytes], {type:'application/octet-stream'}));
            const link = node('a'); link.href = url; link.download = `${kit.packageSha256}.loopkit`;
            try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
          }, {signal:view});
          status.textContent = 'Hashes match the registry. Publisher identity is not verified.';
          detail.append(node('h3', `${kit.name} · ${kit.version}`), info, download,
            node('p', 'Confirm the manifest hash through a trusted channel before using loop assembly unpack. Inspect native code and dependencies before running them.'));
        } catch {
          if (current() && !view.aborted) status.textContent = 'Kit withdrawn, unavailable or failed verification. Refresh the catalog.';
        }
      }
    } catch {
      if (current()) status.textContent = 'Could not read kits. Check the origin and try again.';
    }
  }, {signal:lifetime});
  reset();
  return {root, reset};
}
