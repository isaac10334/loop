import { kitCatalog, ManifestPinError, type Kit } from './kits.js';

// Reviewed outside the Registry. A catalog edit cannot add a trusted version.
export const alphaOrigin = 'https://registry.loopkit.duckdns.org:8443';
const palettePins = new Map([
  ['1.0.0', 'a097c8c4eafe0c0859d1846e56f9784ff804e5985c9acbe328f97067aadeb5a7'],
  ['1.1.0', '9c33d9f422fc525c43b771ca57537d90ea76d8e28a1af05a97f4da318fdf6109'],
]);
export function checkAlphaKit(origin: string, kit: Kit) {
  if (origin !== alphaOrigin) return;
  if (kit.name !== 'kit-workshop' || kit.contract !== 'filter:tones/palette@1.0.0' ||
      kit.target !== 'x86_64-pc-windows-msvc' || palettePins.get(kit.version) !== kit.manifestSha256) {
    throw new ManifestPinError('This listing does not match a reviewed Loop Cloud kit. No package was requested.');
  }
}

/** Read-only browser. No stored origin, operator credential or package activation. */
export function kitPanel(doc: Document, lifetime: AbortSignal, view: 'marketplace' | 'cloud' = 'marketplace') {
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
  const pinLabel = node('label', 'Expected manifest SHA-256 (optional)');
  const pin = node('input', '', 'manifest-pin');
  pin.autocomplete = 'off'; pin.spellcheck = false; pin.autocapitalize = 'off';
  pin.placeholder = 'Paste a hash from a trusted source'; pinLabel.append(pin);
  const actions = node('div'); actions.className = 'market-featured-actions';
  const connect = button('Find kits / refresh', 'connect');
  const disconnect = button('Disconnect', 'disconnect');
  actions.append(connect, disconnect);
  const status = node('p', '', 'status'); status.setAttribute('role', 'status');
  const list = node('div', '', 'list');
  const detail = node('div', '', 'detail');
  const alpha = button(view === 'cloud' ? 'Load available versions' : 'Browse Loop Cloud alpha', 'alpha');
  alpha.addEventListener('click', () => {
    input.value = alphaOrigin;
    connect.click();
  }, {signal:lifetime});
  if (view === 'cloud') {
    root.append(node('summary', 'Registry · Windows x64'),
      node('p', 'Select a version of kit-workshop to check its files without running any kit code.'),
      alpha, status, list, detail);
  } else root.append(node('summary', 'Provider kits · Loop Cloud alpha'),
    node('p', 'Compare two Windows palette kits. Version 1.1.0 changes the Rust and web palettes while keeping the same Wasm provider.'),
    alpha, node('p', `Connect to ${alphaOrigin} or enter another registry below. No sign-in, installation or execution.`),
    label, pinLabel, actions, status, list, detail);
  let session: AbortController | undefined;
  let selection: AbortController | undefined;
  function reset() {
    session?.abort(); selection?.abort(); session = selection = undefined;
    list.replaceChildren(); detail.replaceChildren(); status.textContent = view === 'cloud' ? '' : 'Disconnected.';
  }
  pin.addEventListener('input', () => {
    if (!selection) return;
    selection.abort(); selection = undefined;
    detail.replaceChildren(); status.textContent = 'Manifest hash changed. Select a kit again.';
  }, {signal:lifetime});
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
        const title = `${kit.name} · ${kit.version}`;
        const open = button(view === 'cloud' ? title : `${title} — ${kit.target} · ${kit.contract}`, 'open');
        open.addEventListener('click', () => void select(kit), {signal}); list.append(open);
      }
      async function select(kit: Kit) {
        if (!current()) return;
        selection?.abort(); selection = new AbortController();
        const view = selection.signal;
        const expected = pin.value;
        const selected = () => current() && !view.aborted && pin.value === expected;
        detail.replaceChildren(); status.textContent = 'Checking package, manifest and file hashes…';
        try {
          checkAlphaKit(catalog.origin, kit);
          const result = await catalog.verify(kit, view, expected);
          if (!selected()) return;
          const info = node('dl');
          for (const [name, value] of [['Target',kit.target], ['Contract',kit.contract], ['Providers',result.providers.join(' / ')],
            ['Package SHA-256',kit.packageSha256], ['Manifest SHA-256',kit.manifestSha256]] as const) {
            info.append(node('dt',name), node('dd',value));
          }
          const download = button(`Download kit · ${kit.sizeBytes.toLocaleString()} bytes`, 'download');
          download.addEventListener('click', () => {
            if (!selected()) return;
            const url = URL.createObjectURL(new Blob([result.bytes], {type:'application/octet-stream'}));
            const link = node('a'); link.href = url; link.download = `${kit.packageSha256}.loopkit`;
            try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
          }, {signal:view});
          status.textContent = expected
            ? 'Manifest matches your SHA-256. Publisher identity is not verified.'
            : catalog.origin === alphaOrigin
              ? 'Manifest matches the Marketplace pin. Publisher identity is not verified.'
              : 'Hashes match the registry. Publisher identity is not verified.';
          detail.append(node('h3', `${kit.name} · ${kit.version}`), info, download,
            node('p', 'Confirm the manifest hash through a trusted channel before using loop assembly unpack. Inspect native code and dependencies before running them.'));
        } catch (error) {
          if (selected()) status.textContent = error instanceof ManifestPinError
            ? error.message : 'Kit withdrawn, unavailable or failed verification. Refresh the catalog.';
        }
      }
    } catch {
      if (current()) status.textContent = 'Could not read kits. Check the origin and try again.';
    }
  }, {signal:lifetime});
  reset();
  return {root, reset};
}
