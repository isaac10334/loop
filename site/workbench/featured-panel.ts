import { featured, type FeaturedEntry, type FeaturedDetail } from './featured.js';

/** Independent anonymous opt-in: never shares the registry client or its credentials. */
export function featuredPanel(doc: Document, signal: AbortSignal) {
  const root = doc.createElement('details');
  root.className = 'market-featured';
  root.dataset.featured = 'panel';
  const summary = doc.createElement('summary');
  summary.textContent = 'Curated anonymous releases';
  const note = doc.createElement('p');
  note.textContent = 'Optional operator-curated list, not ordinary public/private visibility. Verify and download only; no code runs or permissions are granted. The operator may change or withdraw releases.';
  const label = doc.createElement('label');
  label.textContent = 'Operator origin (HTTPS or HTTP 127.0.0.1)';
  const input = doc.createElement('input');
  input.type = 'url'; input.autocomplete = 'off'; input.placeholder = 'https://operator.example';
  input.dataset.featured = 'origin';
  label.append(input);
  const actions = doc.createElement('div'); actions.className = 'market-featured-actions';
  function makeButton(text: string, key: string) {
    const button = doc.createElement('button'); button.type = 'button'; button.textContent = text; button.dataset.featured = key; return button;
  }
  const connect = makeButton('Connect / refresh', 'connect');
  const disconnect = makeButton('Disconnect', 'disconnect');
  actions.append(connect, disconnect);
  const status = doc.createElement('p'); status.dataset.featured = 'status'; status.setAttribute('role', 'status');
  const list = doc.createElement('div'); list.dataset.featured = 'list';
  const detail = doc.createElement('div'); detail.dataset.featured = 'detail';
  root.append(summary, note, label, actions, status, list, detail);
  let client: ReturnType<typeof featured> | undefined;
  let generation = 0;
  let verified: FeaturedDetail | undefined;
  function reset(message = 'Disconnected. Freshness unknown.') {
    generation++; client?.close(); client = undefined; verified = undefined;
    list.replaceChildren(); detail.replaceChildren(); status.textContent = message;
  }
  function current(ticket: number, active: ReturnType<typeof featured>, origin: string) {
    return !signal.aborted && generation === ticket && client === active && input.value === origin;
  }
  input.addEventListener('input', () => reset('Origin changed. Disconnected; freshness unknown.'), { signal });
  disconnect.addEventListener('click', () => reset(), { signal });
  signal.addEventListener('abort', () => reset(), { once: true });
  connect.addEventListener('click', async () => {
    reset('Contacting operator; freshness unknown.');
    const raw = input.value;
    let active: ReturnType<typeof featured>;
    try { active = featured(raw); client = active; } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'Invalid origin.'; return;
    }
    const ticket = generation;
    try {
      const rows = await active.list();
      if (!current(ticket, active, raw)) return;
      status.textContent = `List fetched ${new Date().toLocaleString()} from ${active.origin}. Current availability may change.`;
      if (!rows.length) { list.textContent = 'No curated releases in this response.'; return; }
      for (const row of rows) {
        const button = makeButton(`${row.name} · ${row.version} — ${row.org_slug}/${row.project_slug}`, 'open');
        button.addEventListener('click', () => void select(row, active, raw), { signal });
        list.append(button);
      }
    } catch {
      if (current(ticket, active, raw)) reset('List unavailable or withdrawn; freshness unknown.');
    }
  }, { signal });
  async function select(row: FeaturedEntry, active: ReturnType<typeof featured>, raw: string) {
    const ticket = ++generation;
    verified = undefined; detail.replaceChildren();
    status.textContent = 'Checking release; availability unknown.';
    try {
      const result = await active.detail(row);
      if (!current(ticket, active, raw)) return;
      verified = result;
      status.textContent = `Verified ${new Date().toLocaleString()} from ${active.origin}; availability may change.`;
      const heading = doc.createElement('h3'); heading.textContent = `${row.name} · ${row.version}`;
      const meta = doc.createElement('dl');
      for (const [name, value] of Object.entries(row)) {
        const term = doc.createElement('dt'); term.textContent = name;
        const description = doc.createElement('dd'); description.textContent = value;
        meta.append(term, description);
      }
      const sourceLabel = doc.createElement('h4'); sourceLabel.textContent = 'Verified source';
      const source = doc.createElement('pre'); source.tabIndex = 0; source.textContent = result.source;
      const download = makeButton('Download verified WebAssembly', 'download');
      download.addEventListener('click', () => {
        if (!current(ticket, active, raw) || verified !== result) return;
        const url = URL.createObjectURL(new Blob([result.wasm.slice()], { type: 'application/wasm' }));
        const link = doc.createElement('a'); link.href = url; link.download = `${row.release_id}.wasm`;
        link.click(); setTimeout(() => URL.revokeObjectURL(url), 0);
      }, { signal });
      detail.append(heading, meta, sourceLabel, source, download);
    } catch {
      if (current(ticket, active, raw)) {
        verified = undefined; detail.replaceChildren();
        status.textContent = 'Release unavailable, withdrawn or failed verification; freshness unknown.';
      }
    }
  }
  reset();
  return { root, reset };
}
