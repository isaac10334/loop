/** Workbench-owned editor. The borrowed operation document and host grants outlive this mount. */
import { createDomSurface } from '@loop-kit/host-browser';
import { h } from '@loop-kit/ui';
import { createDocument } from '../document.js';
import { applyNote, burst, createSession, initialNotes, maxBody, type Action, type NoteCommand, type NoteDocument } from './model.js';
import { style } from './style.js';
export { applyNote, initialNotes, type Notes, type NoteCommand } from './model.js';

export function mountNotes(root: HTMLElement, options: {
  document?: NoteDocument;
  stream?: (receive: (sample: number) => void) => () => void;
} = {}) {
  const doc = options.document ?? createDocument(initialNotes(), applyNote);
  const owner = root.ownerDocument;
  const win = owner.defaultView!;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const session = createSession();
  const container = owner.createElement('section');
  container.className = 'wb-notes';
  container.setAttribute('aria-label', 'Notebook');
  function element<K extends keyof HTMLElementTagNameMap>(tag: K, parent: HTMLElement, text = '') {
    const node = owner.createElement(tag);
    node.textContent = text;
    parent.append(node);
    return node;
  }
  element('style', container, style);
  const split = element('div', container);
  split.className = 'notes-split';
  const aside = element('div', split);
  element('h3', aside, 'Notebook');
  const picker = element('div', aside);
  const list = createDomSurface({ root: picker, signal });
  const pane = element('div', split);
  const heading = element('h3', pane);
  const controls = element('div', pane);
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', 'Note actions');
  const bar = createDomSurface({ root: controls, signal });
  // Multiline editing, native composition and the draft undo stack belong to the browser.
  const field = element('textarea', pane);
  field.maxLength = maxBody;
  const footer = element('div', pane);
  const status = element('span', footer);
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const count = element('span', footer);
  element('small', pane, 'Ctrl+S to save · Esc to return to the list · Undo applies to saved changes outside the editor.');
  const activity = element('small', aside);
  root.append(container);

  let selected = doc.state.notes[0]!.id, composing = false, notice = 'Ready';
  let revision = -1, listVersion = -1, unsubscribed = 0;
  const redo: NoteCommand[] = [];
  const current = () => doc.state.notes.find(note => note.id === selected);
  const selectedRow = () => picker.querySelector<HTMLElement>('[aria-selected=true]');
  function renderList() {
    void list.render({ revision: ++listVersion, root: h('list', { key: 'documents', label: 'Notes' },
      ...doc.state.notes.map(note => h('text', { key: `row-${note.id}`, text: note.title }))) });
    picker.firstElementChild!.setAttribute('role', 'listbox');
    for (const item of picker.querySelectorAll<HTMLElement>('[data-loop-key^="row-"]')) {
      const active = item.dataset.loopKey === `row-${selected}`;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(active));
      item.tabIndex = active ? 0 : -1;
    }
  }
  function renderEditor() {
    const note = current();
    const title = note?.title ?? 'Removed note · recovery draft';
    if (heading.textContent !== title) heading.textContent = title;
    field.setAttribute('aria-label', title);
    const value = session.draft?.body ?? note?.body ?? '';
    if (!composing && field.value !== value) field.value = value;
    count.textContent = `${value.length.toLocaleString()} characters`;
    const busy = !!session.pending, dirty = !!session.draft;
    const button = (key: string, label: string, disabled: boolean) => h('button', { key, label, text: label, disabled: busy || disabled });
    void bar.render({ revision: ++revision, root: h('row', { key: 'actions' },
      button('save', 'Save', !dirty || !note), button('undo', 'Undo', dirty || !doc.head),
      button('redo', 'Redo', dirty || !redo.length), button('remove', 'Delete', dirty || doc.state.notes.length <= 1),
      dirty ? button('discard', 'Discard draft', false) : null) });
    const message = busy ? 'Saving…' : notice;
    if (status.textContent !== message) status.textContent = message;
  }
  function select(id: string) {
    if (signal.aborted || composing || session.pending) return;
    if (session.draft && id !== selected) {
      notice = 'Save or discard this draft before switching.';
      renderEditor(); field.focus(); return;
    }
    if (!doc.state.notes.some(item => item.id === id)) return;
    selected = id;
    notice = session.draft ? 'Unsaved draft' : 'Ready';
    renderList(); renderEditor(); selectedRow()?.focus();
  }
  const off = doc.subscribe(fact => {
    session.accepted(fact.head, fact.command, fact.actor === 'notes');
    if (fact.command.type !== 'edit') {
      if (!current() && !session.draft) selected = doc.state.notes[Math.min(fact.command.index, doc.state.notes.length - 1)]!.id;
      renderList();
    }
    if (fact.command.type !== 'edit' || fact.command.id === selected) renderEditor();
  });
  const pulses = burst(flush => {
    const id = win.requestAnimationFrame(flush);
    return () => win.cancelAnimationFrame(id);
  }, sample => { activity.textContent = `Activity ${sample}`; });
  const stop = options.stream?.(pulses.push);

  async function action(key: Action | 'discard') {
    if (signal.aborted || composing || session.pending) return;
    const note = current(), draft = session.draft;
    if (key === 'discard') {
      session.discard(doc.head);
      if (!note) selected = doc.state.notes[0]!.id;
      select(selected); field.focus(); return;
    }
    if (!note || (key === 'save') !== !!draft || (key === 'redo' && !redo.length)) return;
    const request = session.request(key, doc.head);
    const command: NoteCommand | undefined = key === 'save' ? { type: 'edit', ...draft! }
      : key === 'remove' ? { type: 'remove', note, index: doc.state.notes.indexOf(note) }
      : key === 'redo' ? redo.at(-1) : undefined;
    renderEditor();
    try {
      const before = doc.state;
      const fact = await (command ? doc.submit('notes', command, request.head) : doc.undo('notes', request.head));
      if (signal.aborted) return;
      if (key === 'undo') redo.push(applyNote(before, fact.command).inverse);
      else if (key === 'redo') redo.pop();
      else redo.length = 0;
      const latest = session.finish(request, 'completed', fact.head, draft?.body);
      notice = latest ? `Saved · revision ${fact.head}` : 'Newer draft not saved';
      if (fact.command.type === 'restore') { selected = fact.command.note.id; renderList(); }
    } catch (error) {
      if (signal.aborted) return;
      const conflict = error instanceof Error && ['E_STALE_HEAD', 'E_CONFLICT'].includes(error.message);
      session.finish(request, conflict ? 'stale' : 'denied', doc.head);
      notice = (conflict ? 'Note changed elsewhere.' : 'Action refused.') + (draft ? ' Draft retained.' : '');
    }
    renderEditor();
    if (key === 'remove') selectedRow()?.focus();
    else if (!owner.activeElement || owner.activeElement === owner.body) field.focus();
  }
  async function events(surface: typeof bar) {
    while (!signal.aborted) {
      const event = await surface.nextEvent();
      if (!event || signal.aborted) break;
      if (event.revision !== surface.frame?.revision) continue;
      if (event.type === 'select' && typeof event.value === 'string') select(event.value.slice(4));
      if (event.type === 'activate') void action(event.key as Action | 'discard');
    }
  }
  function edit() {
    const note = current();
    if (composing || field.value === (session.draft?.body ?? note?.body)) return;
    if (note || session.draft) {
      session.edit(note ?? { id: selected, body: session.draft!.before, title: '' }, field.value, doc.head);
      notice = session.draft ? 'Unsaved draft' : 'No changes';
      renderEditor();
    }
  }
  field.addEventListener('compositionstart', () => { composing = true; }, { signal });
  field.addEventListener('compositionend', () => { composing = false; edit(); }, { signal });
  field.addEventListener('input', edit, { signal });
  container.addEventListener('keydown', e => {
    if (e.defaultPrevented || composing || e.isComposing || e.keyCode === 229 || e.altKey) return;
    const key = e.key.toLowerCase();
    if (e.ctrlKey || e.metaKey) {
      if (key === 's' && !e.shiftKey) { e.preventDefault(); void action('save'); }
      if (key === 'z' && e.target !== field) { e.preventDefault(); void action(e.shiftKey ? 'redo' : 'undo'); }
      return;
    }
    if (e.key === 'Escape') { e.preventDefault(); selectedRow()?.focus(); return; }
    if (!picker.contains(e.target as Node)) return;
    const notes = doc.state.notes;
    const index = notes.findIndex(note => note.id === selected);
    const target = { ArrowDown: Math.min(index + 1, notes.length - 1), ArrowUp: Math.max(index - 1, 0), Home: 0, End: notes.length - 1 }[e.key];
    if (typeof target === 'number') { e.preventDefault(); select(notes[target]!.id); }
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); field.focus(); }
  }, { capture: true, signal });
  renderList(); renderEditor();
  void events(bar); void events(list);
  return {
    inspect: () => ({ head: doc.head, trace: session.trace(), stream: pulses.inspect(), unsubscribed,
      listeners: list.inspect().listeners + bar.inspect().listeners }),
    dispose() {
      if (signal.aborted) return;
      lifetime.abort(); session.dispose(doc.head); pulses.dispose();
      off(); unsubscribed++;
      if (stop) { stop(); unsubscribed++; }
      if (!options.document) doc.dispose();
      container.remove();
    },
  };
}
