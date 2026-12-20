import { compareFeatured, featured, openSnapshot, snapshotFile, type FeaturedEntry, type FeaturedDetail } from './featured.js';

function downloadFile(doc: Document, blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = doc.createElement('a'); link.href = url; link.download = filename;
  link.click(); setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Independent anonymous opt-in: never shares the registry client or its credentials. */
export function featuredPanel(doc: Document, signal: AbortSignal) {
  const root = doc.createElement('details');
  root.className = 'market-featured';
  root.dataset.featured = 'panel';
  const summary = doc.createElement('summary');
  summary.textContent = 'Curated anonymous releases';
  const note = doc.createElement('p');
  note.textContent = 'Separate from the publishing connection. Downloads match this operator’s hashes, not proof of authorship. No code runs. Refresh to check for withdrawals.';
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
  const offline = doc.createElement('label'); offline.textContent = 'Open an offline snapshot';
  const file = doc.createElement('input'); file.type = 'file'; file.accept = '.json'; file.dataset.featured = 'load-snapshot';
  offline.append(file);
  root.append(summary, note, label, actions, offline, status, list, detail);
  let reference: FeaturedEntry | undefined;
  file.addEventListener('change', async () => {
    const selected = file.files?.[0]; file.value = '';
    if (!selected) return;
    reset('Checking local file…');
    const ticket = generation;
    try {
      const snapshot = await openSnapshot(selected);
      if (signal.aborted || generation !== ticket) return;
      status.textContent = `Offline snapshot · ${snapshot.fetched} · ${snapshot.origin}. Freshness unknown. Hashes match the file; origin and date are unverified.`;
      render(snapshot.detail);
    } catch {
      if (!signal.aborted && generation === ticket) reset('Invalid offline snapshot. Nothing opened.');
    }
  }, { signal });
  let client: ReturnType<typeof featured> | undefined;
  let generation = 0;
  let verified: FeaturedDetail | undefined;
  function reset(message = 'Disconnected. Freshness unknown.') {
    generation++; client?.close(); client = undefined; verified = undefined; reference = undefined;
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
        const button = makeButton(`${row.name} · ${row.version} — ${row.org_slug}/${row.project_slug} · ${row.release_id}`, 'open');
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
      const fetched = new Date().toISOString();
      status.textContent = `Verified ${fetched} from ${active.origin}; availability may change.`;
      render(result, { origin: active.origin, fetched, raw });
    } catch {
      if (current(ticket, active, raw)) {
        verified = undefined; detail.replaceChildren();
        status.textContent = 'Release unavailable, withdrawn or failed verification; freshness unknown.';
      }
    }
  }
  function render(result: FeaturedDetail, live?: { origin: string; fetched: string; raw: string }) {
    verified = result;
    const row = result.entry;
    const heading = doc.createElement('h3'); heading.textContent = `${row.name} · ${row.version}`;
    const comparison = doc.createElement('p'); comparison.dataset.featured = 'comparison';
    comparison.setAttribute('role', 'status');
    if (reference) comparison.textContent = `Compared with ${reference.name} ${reference.version} (${reference.release_id}): ${compareFeatured(reference, row)}`;
    const meta = doc.createElement('dl');
    for (const [name, value] of Object.entries(row)) {
      const term = doc.createElement('dt'); term.textContent = name;
      const description = doc.createElement('dd'); description.textContent = value;
      meta.append(term, description);
    }
    const grants = doc.createElement('p');
    grants.textContent = 'Requested grants are not reported by this catalog format. No access granted.';
    const sourceLabel = doc.createElement('h4'); sourceLabel.textContent = live ? 'Verified source' : 'Snapshot source';
    const source = doc.createElement('pre'); source.tabIndex = 0; source.textContent = result.source;
    const buttons = doc.createElement('div'); buttons.className = 'market-featured-actions';
    function action(text: string, key: string, run: () => void) {
      const button = makeButton(text, key);
      button.onclick = () => {
        if (!signal.aborted && verified === result && (!live || input.value === live.raw)) run();
      };
      buttons.append(button);
      return button;
    }
    if (live) {
      action('Compare with another', 'compare', () => {
        reference = row;
        comparison.textContent = `${row.name} pinned. Choose another release above to compare.`;
      });
      action('Save offline snapshot', 'save-snapshot', () =>
        downloadFile(doc, snapshotFile(result, live.origin, live.fetched), `${row.release_id}.json`));
    }
    action(live ? 'Download verified WebAssembly' : 'Download snapshot WebAssembly', 'download', () =>
      downloadFile(doc, new Blob([result.wasm.slice()], { type: 'application/wasm' }), `${row.release_id}.wasm`));
    const fork = action('Fork source locally', 'fork', () => {
      fork.disabled = true;
      const label = doc.createElement('label');
      label.textContent = 'Local draft only. Save before switching releases. Edits do not change the original WebAssembly.';
      const draft = doc.createElement('textarea'); draft.dataset.featured = 'draft';
      draft.spellcheck = false; draft.rows = 10; draft.value = result.source;
      label.append(draft); detail.append(label);
      action('Reset draft', 'rollback', () => { draft.value = result.source; draft.focus(); });
      action('Save draft text', 'save-draft', () =>
        downloadFile(doc, new Blob([draft.value], { type: 'text/plain' }), `${row.release_id}.draft.txt`));
      draft.focus();
    });
    detail.append(heading, comparison, meta, grants, sourceLabel, source, buttons);
  }
  reset();
  return { root, reset };
}
