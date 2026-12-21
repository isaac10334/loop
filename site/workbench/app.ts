/** Loop Marketplace. Only built-in recipes can enter history. Live state has one owner per connection. */
import { h, type UiEvent } from '@loop-kit/ui';
import { mountAuthor, runLocalSandboxPreview } from './author.js';
import { connection } from './connection.js';
import { exampleQuery, exhibit, outcome, review, type Receipt } from './detail.js';
import { parseRecipe as readRecipe, recipeQuery } from '../press/job.js';
import { cleared, gallery, listing, local, type Listing } from './gallery.js';
import { RegistryError, releaseKey, type Release } from './registry.js';
import { button, panel, row, text } from './surface.js';
import { featuredPanel } from './featured-panel.js';
import { kitPanel } from './kit-panel.js';
import { objectPanel } from './object-panel.js';

export interface WorkbenchHandle { dispose(): Promise<void> }

export async function mountWorkbench(container: HTMLElement): Promise<WorkbenchHandle> {
  const doc = container.ownerDocument;
  const controller = new AbortController();
  const { signal } = controller;
  const handle = { async dispose() {
    if (signal.aborted) return;
    controller.abort('workbench-disposed');
    container.replaceChildren();
  } };
  doc.defaultView?.addEventListener('pagehide', () => void handle.dispose(), { once: true, signal });
  if (container.dataset.view === 'author') {
    container.replaceChildren();
    mountAuthor(container, signal);
  } else {
    mountMarketplace(container, signal);
  }
  return handle;
}

function mountMarketplace(container: HTMLElement, signal: AbortSignal) {
  const doc = container.ownerDocument;
  const win = doc.defaultView!;
  const curated = featuredPanel(doc, signal);
  const kits = kitPanel(doc, signal);
  function resetCatalogs() {
    curated.reset('Marketplace source changed. Disconnected; freshness unknown.');
    kits.reset();
  }
  const root = container.dataset.root ?? '../';
  const source = panel(doc, signal, chooseSource);
  const operator = panel(doc, signal, onCommand);
  const content = panel(doc, signal, onCommand);
  const links = doc.createElement('div');
  links.className = 'market-links';
  const stage = doc.createElement('div');
  stage.className = 'market-stage';
  const result = panel(doc, signal, () => {});
  result.root.setAttribute('role', 'status');
  // Keep the complete, possibly large JSON outside the bounded decision frame.
  const raw = doc.createElement('pre');
  raw.className = 'market-receipt';
  raw.tabIndex = 0;
  stage.append(content.root, result.root, raw, links);
  const author = doc.createElement('div');
  const controls = connection(doc, signal, () => {
    // The form already cleared the old client. Preserve the newly typed token.
    if (pending || connected || status) disconnect('Reconnect to load releases.', false);
  });
  const params = new URLSearchParams(win.location.search);
  let recipe = readRecipe(params);
  let items: readonly Listing[] = local;
  let live = false, connected = false;
  let status = '', page = 0;
  let filters = { ...cleared };
  let selected = local.find(item => item.key === params.get('example'));
  let zoomed = false;
  let approvals = new Set<string>();
  let receipt: Receipt | undefined;
  let reviewed: Listing | undefined;
  let pending: symbol | undefined;
  // One retained desk per static sketch, never per registry row. No draft,
  // search or selection snapshot in storage, URLs or history.state.
  const desks = new Map<string, { root: HTMLElement; controller: AbortController; hasWork: () => boolean }>();
  let editing = !!selected?.component && params.get('desk') === '1';
  let savedBrowse = { page, filters };
  function closeDesks() {
    for (const desk of desks.values()) desk.controller.abort();
    desks.clear();
    author.replaceChildren();
  }
  signal.addEventListener('abort', () => { closeDesks(); pending = undefined; }, { once: true });

  function showDesk(item: Listing) {
    let desk = desks.get(item.key);
    if (!desk) {
      const root = doc.createElement('div');
      const controller = new AbortController();
      const { hasWork } = mountAuthor(root, controller.signal, item, leaveDesk);
      desk = { root, controller, hasWork };
      desks.set(item.key, desk);
    }
    if (author.firstChild !== desk.root) author.replaceChildren(desk.root);
  }
  function select(item?: Listing) {
    editing = false;
    author.replaceChildren();
    selected = item;
    zoomed = false;
    reviewed = undefined;
    receipt = undefined;
    approvals = new Set();
  }
  function reset() {
    page = 0;
    filters = { ...cleared };
    items = live ? [] : local;
    select();
  }
  function disconnect(message = '', clearForm = true) {
    pending = undefined;
    if (clearForm) controls.clear();
    connected = false;
    status = message;
    reset();
    render();
  }
  function chooseSource(event: UiEvent) {
    const registry = event.key === 'source-registry';
    if (registry === live) return;
    if (registry) {
      if ([...desks.values()].some(d => d.hasWork()) && !win.confirm(
        'Switch to a registry? This discards all local drafts and rollback history. Nothing will be sent.')) return;
      closeDesks();
      savedBrowse = { page, filters };
    }
    resetCatalogs();
    live = registry;
    disconnect();
    if (!live) {
      ({ page, filters } = savedBrowse);
      render();
    }
    rememberRoute(false);
    if (live) controls.root.querySelector('input')?.focus();
  }
  function rememberRoute(push: boolean) {
    const query = selected?.example ? exampleQuery(selected.example, recipe) : selected && !live ? `example=${selected.key}${editing ? '&desk=1' : ''}` : '';
    const path = win.location.pathname + (query ? `?${query}` : '');
    // Only mark transitions we pushed. A deep link has no known predecessor.
    if (push) win.history.pushState({ from: editing ? 'sketch' : 'results' }, '', path);
    else win.history.replaceState(selected ? win.history.state : null, '', path);
  }
  function focusView(from?: string, wasEditing = false) {
    if (editing) {
      author.querySelector('textarea')?.focus({ preventScroll: true });
      author.scrollIntoView({ block: 'start' });
    } else if (selected) {
      content.find(wasEditing ? 'fork-playground-btn' : 'back')?.focus({ preventScroll: true });
      stage.scrollIntoView({ block: 'start' });
    } else {
      (content.find(`open:${from}`) ?? content.find('search-input'))?.focus();
    }
  }
  function leaveDesk() {
    if (win.history.state?.from === 'sketch') { win.history.back(); return; }
    editing = false;
    author.replaceChildren();
    rememberRoute(false);
    render();
    focusView(undefined, true);
  }
  win.addEventListener('popstate', () => {
    const from = live ? undefined : selected?.key;
    const wasEditing = editing;
    if (live) {
      resetCatalogs();
      live = false;
      disconnect();
      ({ page, filters } = savedBrowse);
    }
    const query = new URLSearchParams(win.location.search);
    recipe = readRecipe(query);
    select(local.find(item => item.key === query.get('example')));
    editing = !!selected?.component && query.get('desk') === '1';
    render();
    focusView(from, wasEditing);
  }, { signal });

  // Requests are serialized per active client. Source changes always stay
  // interactive: abort immediately, fence every completion (including errors
  // and finally), and never load a write result through a replacement client.
  type Client = NonNullable<typeof controls.client>;
  type Commit = () => void;
  async function perform(action: (client: Client) => Promise<Commit>, writing = false) {
    if (pending || signal.aborted || !live) return;
    const ticket = pending = Symbol();
    status = writing ? 'Writing to registry…' : 'Contacting registry…';
    receipt = undefined;
    try {
      const client = controls.client ?? controls.connect();
      render();
      const commit = await action(client);
      if (pending !== ticket || signal.aborted || client !== controls.client) return;
      status = '';
      commit();
    } catch (error) {
      if (pending !== ticket || signal.aborted) return;
      const message = error instanceof RegistryError ? error.message :
        error instanceof DOMException && error.name === 'TimeoutError' ? 'Registry timed out.' : 'Offline or unreachable. No live result.';
      disconnect(writing ? `${message} Check the destination before retrying the write.` : message);
    } finally {
      if (pending === ticket && !signal.aborted) {
        pending = undefined;
        render();
      }
    }
  }
  async function reload(client: Client, created?: Release): Promise<Commit> {
    const rows = await client.list();
    const index = created ? rows.findIndex(r => releaseKey(client.origin, r) === releaseKey(client.origin, created)) : -1;
    if (created && index < 0) throw new RegistryError('Write returned, but the new release was not found in the catalog.');
    return () => {
      reset();
      items = rows.map(row => listing(row, client.origin));
      if (!connected) controls.root.open = false;
      connected = true;
      controls.remember();
      if (created) select(items[index]);
    };
  }
  function destinationReady() {
    if (controls.hasDestination()) return true;
    status = 'Enter a destination organization and project before writing.';
    render();
    return false;
  }
  controls.publish.addEventListener('click', () => {
    if (connected && destinationReady() && controls.checkWorld()) void perform(async client => reload(client, await controls.publishFile()), true);
  }, { signal });

  function link(label: string, href: string) {
    const a = doc.createElement('a');
    a.textContent = label;
    a.href = href;
    links.append(a);
  }
  function render() {
    if (signal.aborted) return;
    source.commit(row('sources', text('source-title', 'Source'),
      button('offline-btn', 'Built-in'), button('source-registry', 'Self-hosted registry'),
      text('source-note', live ? 'One publishing connection at a time' : 'Built-in needs no connection')));
    source.find('offline-btn')!.setAttribute('aria-pressed', String(!live));
    source.find('source-registry')!.setAttribute('aria-pressed', String(live));
    controls.root.hidden = operator.root.hidden = !live;
    controls.setBusy(!!pending);
    const connectionStatus = connected ? `${controls.client!.origin} · ${items.length} live releases` : 'Disconnected';
    const command = connected ? 'Refresh releases' : 'Connect to registry';
    operator.commit(row('cloud-bar', button('connect-cloud-btn', command, command, !!pending),
      ...(connected || pending ? [button('disconnect', 'Disconnect')] : []),
      h('metric', { key: 'cloud-status-metric', label: 'Registry connection', text: status || connectionStatus })));
    content.root.inert = !!pending;
    content.root.hidden = live && !connected;
    links.replaceChildren();
    result.root.hidden = raw.hidden = !receipt;
    result.commit(outcome(receipt));
    raw.textContent = receipt?.details ?? '';
    if (receipt) {
      raw.scrollTop = 0;
      result.root.scrollIntoView({ block: 'nearest' });
    }
    reviewed = undefined;
    stage.hidden = editing;
    author.hidden = !editing;
    if (editing && selected) {
      showDesk(selected);
      return;
    }
    if (selected?.example) {
      const example = selected.example;
      content.commit(exhibit(example, recipe, zoomed));
      content.find('loupe')?.setAttribute('aria-pressed', String(zoomed));
      link('Open in Playground', `${root}playground/?${exampleQuery(example, recipe)}`);
      if (example.id === 'press') {
        link('Return to press', `${root}?${recipeQuery(recipe)}`);
        for (const screen of ['halftone', 'engraving']) {
          content.find(`plate:${screen}`)!.setAttribute('aria-pressed', String(recipe.screen === screen));
        }
      }
    } else if (selected?.component) {
      const client = controls.client;
      const frame = (blocked: boolean) => review(selected!, client?.origin, approvals, !!client?.authenticated, blocked, desks.has(selected!.key));
      if (!content.commit(frame(false))) {
        content.commit(frame(true));
      } else if (!selected.component.reviewBlocked) {
        reviewed = selected;
        if (live && selected.component.source.length > 3800) {
          const full = doc.createElement('details');
          const summary = doc.createElement('summary');
          summary.textContent = 'Full WIT source';
          const code = doc.createElement('pre');
          code.textContent = selected.component.source;
          full.append(summary, code);
          links.append(full);
        }
      }
    } else if (!content.commit(gallery(items, filters, page, live, new Set(desks.keys())))) {
      content.commit(row('display-limit', text('display-error', 'This view exceeds the display budget. Narrow the results.'), button('clear-filters', 'Clear filters')));
    }
    const search = content.find('search-input');
    search?.setAttribute('placeholder', live ? 'Search names, IDs or WIT worlds' : 'Search examples and sketches');
    search?.setAttribute('autocomplete', 'off');
    const heading = content.find('detail-header');
    heading?.setAttribute('role', 'heading');
    heading?.setAttribute('aria-level', '2');
  }

  // DOM inputs normally publish change on blur. Commit each search edit via
  // the same validated Loop event path; leave IME drafts alone until committed.
  function searchEdit(event: Event) {
    const input = event.target as HTMLInputElement;
    if (input.dataset.loopKey === 'search-input' && !(event as InputEvent).isComposing && input.value !== filters.query) {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
  content.root.addEventListener('input', searchEdit, { signal });
  content.root.addEventListener('compositionend', searchEdit, { signal });

  function onCommand({ key, value }: UiEvent) {
    if (key === 'disconnect') { disconnect('Disconnected.'); return; }
    if (pending || signal.aborted) return;
    if (key === 'connect-cloud-btn') { void perform(client => reload(client)); return; }
    if (key === 'back') {
      if (!live && win.history.state?.from === 'results') { win.history.back(); return; }
      const from = selected?.key;
      select();
      if (!live) rememberRoute(false);
      render();
      content.find(`open:${from}`)?.focus();
      return;
    }
    if (key.startsWith('open:')) {
      const item = items.find(i => i.key === key.slice(5));
      if (!item) return;
      // Move focus off the retiring row before the renderer removes its
      // branch. Otherwise a browser may lay out the whole gallery twice.
      stage.tabIndex = -1;
      stage.focus({ preventScroll:true });
      select(item);
      if (!live) rememberRoute(true);
      render();
      focusView();
      return;
    }
    if (key === 'loupe') {
      zoomed = !zoomed;
      render();
      return;
    }
    if (key.startsWith('plate:') || key === 'reset-recipe') {
      if (key === 'reset-recipe') recipe = { screen: 'halftone', register: 0 };
      else recipe = { ...recipe, screen: key === 'plate:engraving' ? 'engraving' : 'halftone' };
      rememberRoute(false);
      render();
      return;
    }
    if (!selected) {
      if (key === 'page-prev' || key === 'page-next') page += key === 'page-next' ? 1 : -1;
      else {
        if (key === 'clear-filters') filters = { ...cleared };
        if (typeof value === 'string') {
          if (key === 'search-input') {
            if (filters.query === value) return;
            filters.query = value;
          } else if (key === 'filter-kind') filters.kind = value;
          else if (key === 'filter-purpose') filters.purpose = value;
        }
        page = 0;
      }
      render();
      if (key === 'clear-filters' || key === 'page-prev' || key === 'page-next') content.find('search-input')?.focus();
      return;
    }
    const current = reviewed?.component;
    if (!current || reviewed !== selected) return;
    if (live && (!controls.client || reviewed.pin !== releaseKey(controls.client.origin, current))) return;
    if (key.startsWith('cap-toggle:')) {
      const id = current.capabilities[Number(key.split(':')[1])];
      if (!id) return;
      approvals = new Set(approvals); // Invalidate any pending local check of the previous grants.
      if (approvals.has(id)) approvals.delete(id); else approvals.add(id);
      receipt = undefined;
      render();
      return;
    }
    if (live) {
      if (key === 'fork-registry-btn') {
        if (!destinationReady()) return;
        void perform(async client => reload(client, await client.fork(current, ...controls.target())), true);
      } else if (key === 'fetch-btn') {
        void perform(async client => {
          const size = await client.verify(current);
          return () => { receipt = { code: 'VERIFIED', ok: true, summary: `Verified ${size} bytes`, details: `SHA-256 ${current.sha256}` }; };
        });
      } else if (key === 'run-preview-btn') {
        void perform(async client => {
          const result = await client.preview(current, [...approvals]);
          return () => { receipt = result; approvals.clear(); };
        });
      }
    } else if (key === 'run-preview-btn') {
      const grants = approvals;
      const map = Object.fromEntries([...grants].map(id => [id, true]));
      void runLocalSandboxPreview(current, map).then(result => {
        if (approvals !== grants || signal.aborted) return;
        receipt = result;
        render();
      });
    } else if (key === 'fork-playground-btn') {
      // Copy the sketch's declared requests, never a preview approval.
      editing = true;
      receipt = undefined;
      approvals = new Set();
      rememberRoute(true);
      render();
      focusView();
    }
  }
  render();
  container.replaceChildren(source.root, curated.root, kits.root, controls.root, operator.root, stage, objectPanel(doc, signal), author);
}

if (typeof document !== 'undefined') {
  const start = () => {
    const root = document.getElementById('loop-workbench-root');
    if (root) void mountWorkbench(root);
  };
  window.addEventListener('pageshow', event => { if (event.persisted) start(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}
