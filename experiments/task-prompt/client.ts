import { workspace, provider, clean, list, plan, run, stream, fixtureStart, fixtureApprove, fixtureStop, type FixtureView, type Task } from './ports';
import { Sessions, type Thread } from './session';

import { Panel, proposePanel } from './panel';
import { reconnect } from './ports';
const panel = new Panel(clean);
let paneClosed = false, paneLeft = false;
const root = document.querySelector<HTMLElement>('#app')!;
let typing = false;
let ready = false;
let tasks: Task[] = [];
let taskSearch = '';
let discoveryError = '';
let fixture: FixtureView | undefined, fixtureError = '', fixtureBusy = false, fixtureEpoch = 0;
async function fixtureAction(action:()=>Promise<FixtureView>) {
  const epoch=++fixtureEpoch; fixtureBusy=true; fixtureError=''; render();
  try { const result=await action(); if(epoch===fixtureEpoch) fixture=result; }
  catch(e) { if(epoch===fixtureEpoch) fixtureError=e instanceof Error ? e.message : String(e); }
  finally { if(epoch===fixtureEpoch) { fixtureBusy=false; render(); } }
}
function stopFixture() { ++fixtureEpoch; fixtureBusy=false; fixture=undefined; fixtureError=''; render(); void fixtureStop(new AbortController().signal).catch(e=>{ fixtureError=String(e); render(); }); }
function submitPrompt(t:Thread, value:string) {
  const match=/^change fixture(?:\s+(whole|greeting|punctuation))?$/i.exec(value.trim());
  if(match) { sessions.draft(t,''); void fixtureAction(()=>fixtureStart((match[1] || 'whole').toLowerCase(),new AbortController().signal)); }
  else sessions.submit(t,value);
}
async function discover() {
  try { tasks = (await list(new AbortController().signal)).tasks; discoveryError = ''; }
  catch (e) { tasks = []; discoveryError = e instanceof Error ? e.message : String(e); }
  if (ready) render();
}
const sessions = new Sessions({ plan, run, stream }, (() => { try {
  const prefix = `loop:${workspace}:`;
  return {getItem:(key:string)=>localStorage.getItem(prefix+key), setItem:(key:string,value:string)=>localStorage.setItem(prefix+key,value)};
} catch { return undefined; } })(), () => { if (ready && !typing) render(); });
ready = true;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] { const n = document.createElement(tag); n.className = cls; if (text !== undefined) n.textContent = text; return n; }
import { RecordingSurface, h, type UiNode } from '@loop-kit/ui';
const surface = new RecordingSurface();
let revision = -1, sequence = 0;
let controlsFrame: UiNode[] = [];
function button(label: string, action: () => void, cls = '') {
  const key = `action-${controlsFrame.length}`;
  const node = h('button', {key, label, text:label});
  controlsFrame.push(node);
  const frame = revision;
  const b = el('button', cls, node.text);
  b.type = 'button'; b.dataset.focus = key;
  b.addEventListener('click', async () => {
    if (frame !== revision) return;
    surface.event({revision:frame,sequence:++sequence,key,type:'activate'});
    const event = await surface.nextEvent();
    if(event?.key === key && revision === frame) action();
  });
  return b;
}
function render() {
  ++revision; controlsFrame = [];
  const t = sessions.threads.find(x => x.id === sessions.active)!;
  const focused = document.activeElement as HTMLElement | null; const focusId = focused?.dataset.focus; const position = focused instanceof HTMLTextAreaElement ? focused.selectionStart : undefined;
  root.replaceChildren();
  const shell = el('div', 'shell'); const rail = el('aside', 'rail');
  const brand = el('div', 'brand'); brand.append(el('span', 'mark', '◈'), el('strong', '', 'loop'), el('span', 'brand-note', ' / WORKSPACE')); rail.append(brand);
  rail.append(el('div', 'section-label', 'WORKSPACE'), el('div', 'workspace', String(workspace)), el('div', 'section-head', 'SESSIONS'));
  const list = el('nav', 'sessions'); list.setAttribute('aria-label', 'Sessions');
  for (const item of sessions.threads) { const b = button(item.title, () => sessions.select(item), 'session' + (item.id === t.id ? ' selected' : '')); b.setAttribute('aria-current', item.id === t.id ? 'page' : 'false'); if (item.status === 'running' || item.status === 'planning') b.append(el('span', 'dot', '●')); list.append(b); }
  rail.append(list, button('+ New session', () => sessions.create(), 'new-session'), el('div', 'rail-footer', 'LOCAL FIXTURE  ·  PRIVATE'));
  const main = el('main', 'main'); const top = el('header', 'topbar'); const heading = el('div'); heading.append(el('div', 'eyebrow', 'TASK SESSION'), el('h1', '', t.title));
  const controls = el('div', 'top-actions'); controls.append(button('Move up', () => sessions.move(t, -1), 'secondary'), button('Move down', () => sessions.move(t, 1), 'secondary'), button('Branch', () => sessions.create(t), 'secondary')); const lastPrompt = [...t.entries].reverse().find(e => e.kind === 'user'); if (lastPrompt && (t.status === 'idle' || t.status === 'interrupted')) controls.append(button('Retry', () => sessions.submit(t, lastPrompt.text), 'secondary')); if (t.status === 'running' || t.status === 'planning' || t.status === 'approval') controls.append(button('Cancel', () => sessions.cancel(t), 'secondary')); top.append(heading, controls); main.append(top);
  const body = el('div', 'body'); const conversation = el('section', 'conversation'); conversation.setAttribute('aria-label', 'Transcript');
  if (!t.entries.length) { const welcome = el('div', 'welcome'); welcome.append(el('div', 'welcome-icon', '✳'), el('div', 'eyebrow', 'YOUR WORKSPACE, IN CONTEXT'), el('h2', '', 'What are we working on?'), el('p', '', 'Ask a question, inspect a task, or pick up where you left off.')); const suggestions = el('div', 'suggestions'); suggestions.append(button('Why did dev fail?  ↗', () => sessions.submit(t, 'why did dev fail?'), 'chip')); welcome.append(suggestions); conversation.append(welcome); }
  else for (const e of t.entries.filter(e => e.kind !== 'tool' && e.kind !== 'proposal' && e.kind !== 'receipt')) { const row = el('article', 'message ' + e.kind); row.append(el('div', 'message-label', e.kind === 'user' ? 'YOU' : e.kind.toUpperCase()), el('pre', '', e.text));
    if (e.kind === 'user' || e.kind === 'assistant') {
      row.append(button('Branch here', () => sessions.create(t,e.id), 'secondary'));
      if(e.kind === 'user') row.append(button('Retry in branch', () => {
        if (sessions.threads.length >= 30) return;
        const branch = sessions.create(t,e.id);
        sessions.submit(branch,e.text);
      }, 'secondary'));
    }
    conversation.append(row); }
  if (t.status === 'planning' || t.status === 'running') conversation.append(el('div', 'activity', '●  Working…'));
  if (t.status === 'interrupted') conversation.append(el('div', 'activity', 'Interrupted. You can branch or retry your prompt.'));
  const composer = el('div', 'composer'); const area = el('textarea'); area.placeholder = 'Ask Loop anything…'; area.setAttribute('aria-label', 'Message'); area.dataset.focus = 'composer'; area.value = t.draft; area.rows = 3; area.addEventListener('input', () => { typing = true; sessions.draft(t, area.value); typing = false; }); area.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submitPrompt(t, area.value); } });
  const composerFoot = el('div', 'composer-foot'); composerFoot.append(el('span', 'context-chip', `◉ ${String(provider)}`), el('span', 'hint', 'Enter to send · Shift + Enter for new line')); const send = button('Send  ↗', () => submitPrompt(t, area.value), 'send'); send.disabled = t.status === 'running' || t.status === 'planning' || t.status === 'approval'; composerFoot.append(send); composer.append(area, composerFoot);
  const center = el('div', 'center'); center.append(conversation, composer); body.append(center);
  const inspector = el('aside', 'inspector'); let width = 310; try { width = Math.max(240, Math.min(480, Number(localStorage.getItem('loop-task-prompt-pane-width')) || 310)); } catch {} inspector.style.width = `${width}px`; const sizeLabel = el('label', 'size-label', 'Pane width '); const size = el('input'); size.type = 'range'; size.min = '240'; size.max = '480'; size.step = '10'; size.value = String(width); size.setAttribute('aria-label', 'Activity pane width'); size.addEventListener('input', () => { inspector.style.width = `${size.value}px`; try { localStorage.setItem('loop-task-prompt-pane-width', size.value); } catch {} }); sizeLabel.append(size); inspector.append(el('div', 'eyebrow', 'TASK DETAILS'), el('h2', '', 'Activity & receipts'), sizeLabel, el('p', 'muted', 'Tool requests are inspect-only. Nothing runs without your approval. Avoid entering credentials; local drafts and transcripts are stored in this browser.'));
  const change = el('section', 'detail-card');
  change.append(el('div','detail-title','DISPOSABLE FIXTURE CHANGE'), el('p','muted','Type “change fixture whole”, “change fixture greeting”, or “change fixture punctuation” and press Enter. This opt-in creates a temporary fixture, never a workspace file.'));
  if (fixtureError) change.append(el('pre','',fixtureError));
  if (fixture) {
    change.append(el('pre','',JSON.stringify(fixture,null,2)));
    if (fixture.gate && !fixtureBusy) change.append(button(`Approve ${fixture.stage}`,()=>void fixtureAction(()=>fixtureApprove(fixture!.gate,new AbortController().signal)),'send'));
  }
  if (fixtureBusy) change.append(button('Stop fixture work',stopFixture,'secondary'));
  if (fixture || fixtureBusy) change.append(button('Reject & revoke fixture',stopFixture,'secondary'));
  inspector.append(change);
  if (!clean) {
  const catalog = el('section', 'task-catalog');
  catalog.append(el('h2', '', 'Workspace tasks'), button('Refresh tasks', () => { void discover(); }, 'secondary'));
  const search = el('input'); search.type = 'search'; search.placeholder = 'Search tasks'; search.setAttribute('aria-label', 'Search tasks'); search.value = taskSearch;
  const results = el('div', 'task-results');
  function showTasks() {
    results.replaceChildren();
    if (discoveryError) results.append(el('p', 'muted', discoveryError));
    for (const task of tasks.filter(x => JSON.stringify(x).toLowerCase().includes(taskSearch.toLowerCase()))) {
      const card = el('section', 'detail-card');
      card.append(el('div', 'detail-title', task.id), el('pre', '', `Provider: ${task.provider}\nProvenance: ${task.provenance}\nTarget: ${task.target}\nCost: ${task.cost}\nRequested: ${task.requested.join(', ') || 'none'}\nGrants: ${task.grants.join(', ') || 'none'}\nUnavailable: ${task.unavailable ?? 'no'}`));
      const choose = button('Preview ' + task.id, () => sessions.plan(t, task.id), 'secondary');
      choose.disabled = task.provider !== 'local:manifest@1' || task.unavailable != null || !['idle', 'interrupted'].includes(t.status);
      card.append(choose); results.append(card);
    }
  }
  search.dataset.focus = 'task-search';
  search.addEventListener('input', () => { taskSearch = search.value; render(); });
  catalog.append(search, results); inspector.append(catalog); showTasks();
  }
  const events = t.entries.filter(e => ['tool', 'proposal', 'receipt'].includes(e.kind));
  if (!events.length) inspector.append(el('div', 'empty', 'No task activity yet.'));
  for (const e of events) { const card = el('section', 'detail-card'); card.append(el('div', 'detail-title', e.kind === 'proposal' ? 'PROPOSED TASK' : e.kind === 'receipt' ? 'RECEIPT / DIFF' : 'TOOL REQUEST'), el('pre', '', e.text)); if (e.kind === 'proposal' && t.status === 'approval' && e === events.filter(x => x.kind === 'proposal').at(-1)) { card.append(button('Approve & run', () => sessions.approve(t), 'send'), button('Decline', () => sessions.cancel(t), 'secondary')); }
    if (!clean && e.kind==='receipt') {
      try {
        const receipt=JSON.parse(e.text);
        if(receipt.runId) {
          const status=el('p','muted');
          card.append(button('Reconnect by run ID',async()=>{
            try {
              const info=await reconnect(receipt.runId,AbortSignal.timeout(3000));
              status.textContent=info.digest===receipt.digest ? `Verified local record · ${info.state} · attempt ${info.epoch}` : 'Receipt mismatch';
            } catch { status.textContent='Run unavailable or access revoked'; }
          },'secondary'),status);
        }
      } catch { /* no reconnection from truncated data */ }
    }
    inspector.append(card);
  }
  controls.append(button(paneClosed?'Reopen activity':'Hide activity',()=>{paneClosed=!paneClosed; render();},'secondary'));
  inspector.append(button(paneLeft?'Dock right':'Dock left',()=>{paneLeft=!paneLeft; render();},'secondary'));
  if (!clean) {
    const card=el('section','detail-card');
    card.append(el('div','detail-title','LOCAL PANEL · RECEIPT PROJECTION'));
    for (const detailed of [false,true]) card.append(button(detailed?'Preview with digest':'Preview summary',async()=>{
      await panel.preview(proposePanel(detailed)); render();
    },'secondary'));
    const preview=panel.candidate, prior=panel.rollbackPin;
    if(preview) card.append(el('pre','',`${preview.source}\n${preview.sha256}\n${preview.capabilities.join(', ')}`),button('Enable this version',()=>{panel.enable(preview.sha256);render();},'send'));
    if(panel.active) {
      const last=events.filter(e=>e.kind==='receipt').at(-1);
      let projection='No complete receipt in this thread';
      if(last) try {
        const receipt=JSON.parse(last.text);
        projection=panel.project({task:receipt.plan.id,status:receipt.status,digest:receipt.digest});
      } catch { /* truncated receipts are never executed or partially parsed */ }
      card.append(el('pre','',projection),button('Disable panel',()=>{panel.disable();render();},'secondary'));
      if(prior) card.append(button('Roll back panel',()=>{panel.rollback(prior);render();},'secondary'));
    }
    inspector.append(card);
  }
  surface.render({ revision, root: h('column', {key:'task-controls'}, ...controlsFrame) });
  if (!paneClosed) { if (paneLeft) body.prepend(inspector); else body.append(inspector); }
  main.append(body); shell.append(rail, main); root.append(shell);
  if (focusId) { const next = root.querySelector<HTMLElement>(`[data-focus="${focusId}"]`); next?.focus(); if (next instanceof HTMLTextAreaElement && position !== undefined) next.setSelectionRange(position, position); }
}
document.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); root.querySelector<HTMLTextAreaElement>('textarea')?.focus(); } if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'n') { e.preventDefault(); sessions.create(); } });
window.addEventListener('pagehide', () => { void sessions.dispose(); });
render();
if (!clean) void discover();
