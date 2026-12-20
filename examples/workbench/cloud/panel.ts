import { createDomSurface } from '@loop-kit/host-browser';
import { h } from '@loop-kit/ui';
import type { Build, CloudPanel } from '../../../tooling/cloud-compiler/contract.js';
import { active, ready, sha256, Timeline } from './timeline.js';
import { reviewTable } from './table.js';
import './panel.css';

function timing(job: Build, now: number) {
  const seconds = (ms: number) => `${Math.max(0, Math.floor(ms / 1000))}s`;
  if (!active(job)) return `Attempt ${job.generation} · settled ${job.settled}`;
  if (job.status === 'queued') return `In queue ${seconds(now - job.created_ms)}`;
  const beat = job.heartbeat_ms ? `Heartbeat ${seconds(now - job.heartbeat_ms)} ago` : 'Awaiting heartbeat';
  const lost = job.expires_ms && now >= job.expires_ms ? ' · lease expired' : '';
  return `Attempt ${job.generation} · ${beat}${lost}`;
}

/** The native editor owns IME, undo and the tab-local draft. No RPC runs in render. */
export function mountCloud(root: HTMLElement, port: CloudPanel): () => void {
  const doc = root.ownerDocument, box = doc.createElement('div');
  box.className = 'wb-cloud';
  box.innerHTML = `<div class="wb-actions"><h1>Cloud builds</h1><small>Private project · drafts live in this tab only</small></div>
    <div class="split"><section>
      <div class="tools"><h2>Component source</h2><button type="button" data-cmd="submit">Submit snapshot</button></div>
      <textarea aria-label="Component source (WAT)" spellcheck="false" autocomplete="off" autocapitalize="off" wrap="off"></textarea>
      <div class="draft" role="status">Loading starter…</div><div class="accepted" role="status"></div>
      <div class="delivery" role="status"></div>
      <button type="button" data-cmd="retry" hidden>Retry original snapshot</button>
      <button type="button" data-cmd="forget" hidden>Forget retry</button>
    </section><section>
      <h2>Build history</h2><select aria-label="Build history"></select>
      <div class="commands" role="group" aria-label="Build controls"></div>
      <strong class="status" role="status"></strong><div class="timing"></div>
      <div class="diagnostic" role="status"></div><button type="button" data-cmd="jump" hidden>Go to error</button>
      <div class="issue" role="alert"></div><div class="output" role="status" tabindex="0"></div>
      <details><summary>Source, artifact &amp; compiler</summary><div class="receipt"></div></details>
      <h2>Events</h2><pre class="events" aria-label="Build events" tabindex="0"></pre>
    </section></div>`;
  root.append(box);
  const find = (name: string) => box.querySelector<HTMLElement>('.' + name)!;
  const button = (key: string) => box.querySelector<HTMLButtonElement>(`[data-cmd="${key}"]`)!;
  const editor = box.querySelector('textarea')!, picker = box.querySelector('select')!;
  const bar = createDomSurface({root: find('commands')});
  const model = new Timeline(port, render);
  const tables=reviewTable(box.querySelector('section')!,port,()=>model.unknown || model.sending ? undefined : model.current,editor,render);
  let stopped = false, edited = false, retryStarter = false, revision = -1, options = '', controls = '';
  function show(name: string, value: string) {
    const node = find(name);
    if (node.textContent !== value) node.textContent = value;
  }
  function render() {
    const {current: job, unknown, sending, pending, opening, cancelling, output} = model;
    tables.update();
    const labels = model.jobs.map(row => `${row.status} · ${row.id}`);
    if (options !== JSON.stringify(labels)) {
      options = JSON.stringify(labels);
      picker.replaceChildren(...model.jobs.map((row, i) => {
        const option = doc.createElement('option');
        option.value = row.id; option.textContent = labels[i]!;
        return option;
      }));
      picker.disabled = !labels.length;
    }
    if (picker.value !== model.id) picker.value = model.id;
    button('submit').disabled = !!pending || !editor.value;
    button('retry').hidden = button('forget').hidden = !pending || sending;
    show('accepted', model.accepted);
    show('delivery', sending ? 'Submitting snapshot…' : pending ?
      'Delivery unknown. Retry sends the original snapshot, not newer edits. Forgetting does not cancel a build.' : '');
    const state = JSON.stringify([model.id, !!unknown, job?.status, ready(job), opening, cancelling, !!output, tables.busy]);
    if (controls !== state) {
      controls = state;
      const action = (key: string, label: string, disabled: boolean) => h('button', {key, label, text: label, disabled});
      void bar.render({revision: ++revision, root: h('row', {key: 'build-actions'},
        action('refresh', 'Refresh', false),
        action('cancel', cancelling ? 'Cancelling…' : 'Cancel', !!unknown || cancelling || !job || !active(job)),
        action('open', opening ? 'Opening…' : 'Open', !!unknown || opening || !ready(job)),
        action('revoke', 'Revoke', !opening && !output && !tables.busy))});
    }
    show('status', unknown || (job ? `${job.status} · ${job.id}` : 'No builds yet'));
    show('timing', job && !unknown ? timing(job, Date.now()) : '');
    const error = job?.error;
    show('diagnostic', error ? `${error.code}${error.line ? ` · line ${error.line}, column ${error.column ?? 1}` : ''}` : '');
    button('jump').hidden = !error?.line;
    show('issue', [model.issue, model.cleanup].filter(Boolean).join(' '));
    show('output', output ? `Open: ${output}` : job && 'profile' in job.pins ?
      'In Checks → Layout providers, select the matching language and gain, then Find matching build.' :
      'Open runs the selected component with AB [65, 66].');
    show('receipt', job ? `${job.project}\nSource SHA-256: ${job.source_sha256}\nArtifact SHA-256: ${job.digest ?? '—'}\n` +
      ('profile' in job.pins ? 'Paired desktop · reviewed layout templates only' :
        `Wasmtime ${job.pins.wasmtime} · parser ${job.pins.parser} · driver ${job.pins.driver}`) : 'No build selected');
    show('events', job?.events.map(e => `#${e.seq}  ${new Date(e.at_ms).toLocaleTimeString()}  ${e.kind} · attempt ${e.generation} ${e.worker ?? ''}`).join('\n') || 'No events');
  }

  async function actions() {
    while (!stopped) {
      const event = await bar.nextEvent();
      if (!event || stopped) return;
      if (event.type !== 'activate' || event.revision !== revision) continue;
      if (event.key === 'refresh') {
        void model.refresh();
        if (retryStarter && !edited) void loadStarter();
      }
      if (event.key === 'cancel') void model.cancel();
      if (event.key === 'open') void model.open();
      if (event.key === 'revoke') { tables.clear(); model.revoke(); }
    }
  }
  button('jump').onclick = async () => {
    const job = model.current, error = job?.error, source = editor.value;
    if (!job || !error?.line) return;
    const hash = await sha256(source);
    if (stopped || model.current !== job || editor.value !== source) return;
    if (hash !== job.source_sha256) return show('draft', 'This error is for a different source snapshot. Draft unchanged.');
    const lines = source.split('\n'), start = lines.slice(0, error.line - 1).reduce((n, line) => n + line.length + 1, 0);
    const prefix = new TextEncoder().encode(lines[error.line - 1] ?? '').slice(0, (error.column ?? 1) - 1);
    const offset = start + new TextDecoder('utf-8', {ignoreBOM: true}).decode(prefix).length;
    editor.focus(); editor.setSelectionRange(offset, offset + 1);
    editor.scrollTop = (error.line - 1) * editor.scrollHeight / lines.length - editor.clientHeight / 2;
  };
  picker.onchange = () => void model.select(picker.value);
  button('submit').onclick = () => void model.submit(editor.value);
  button('retry').onclick = () => { if (model.pending) void model.submit(model.pending.source); };
  button('forget').onclick = () => model.forget();
  editor.oninput = () => {
    edited = true;
    button('submit').disabled = !!model.pending || !editor.value;
    show('draft', 'Tab-only draft · editing does not change submitted builds.');
  };
  async function loadStarter() {
    retryStarter = false;
    let source: string;
    try { source = await port.starter(); }
    catch {
      retryStarter = true;
      if (!stopped && !edited) show('draft', 'Starter unavailable. Refresh to retry or paste Component WAT.');
      return;
    }
    if (stopped || edited) return;
    tables.clear();
    editor.value = source;
    show('draft', 'echo.wat · edit the starter or submit it as is.');
    render();
  }
  render(); void actions(); void model.refresh(); void loadStarter();
  return () => { stopped = true; tables.dispose(); model.dispose(); bar.dispose(); box.remove(); };
}
