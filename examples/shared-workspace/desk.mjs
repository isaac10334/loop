import { connect, layout, saveDraft } from './client.mjs';

const byId = id => document.getElementById(id);
const editor = byId('text');
let sync, state, key, stored, base;
let dirty = false;

function loadEditor() {
  const source = state.drafts.find(d => d.id === state.selected) ?? state;
  base = source.pin;
  byId('base').textContent = base;
  editor.value = source.text;
  dirty = false;
}

function render() {
  byId('login').hidden = true;
  byId('desk').hidden = false;
  byId('identity').textContent = [state.project, state.user].join(' · ');
  byId('members').textContent = state.members.join(', ');
  byId('present').textContent = state.present.join(', ');
  byId('layout').value = byId('panes').className = state.layout;
  byId('pin').textContent = state.pin;
  byId('accepted').textContent = state.text;
  byId('drafts').replaceChildren(new Option('Accepted text', ''),
    ...state.drafts.map(d => new Option(d.id, d.id)));
  byId('drafts').value = state.selected;
  byId('share').disabled = dirty || !state.selected;
  if (!dirty) loadEditor();
  const variants = byId('variants');
  variants.replaceChildren();
  for (const { user, id, pin, text } of state.variants) {
    const article = document.createElement('article');
    const proposed = document.createElement('pre');
    proposed.textContent = `${user}\nReview ${id}\nBase ${pin}\n\n${text}`;
    article.append(proposed);
    if (state.owner) {
      const button = document.createElement('button');
      button.dataset.id = id;
      button.textContent = 'Accept this review';
      button.onclick = () => run('accept', id);
      article.append(button);
    }
    variants.append(article);
  }
}

function save(next) {
  if (localStorage.getItem(key) !== stored) throw Error('Desk changed in another tab. Reload before saving.');
  const { drafts, selected, layout } = next;
  const json = JSON.stringify({ drafts, selected, layout });
  localStorage.setItem(key, json);
  stored = json;
  state = next;
}

async function run(op, id) {
  const status = byId('status');
  status.textContent = 'Working…';
  byId('login').disabled = byId('desk').disabled = true;
  try {
    if (!state) {
      const token = byId('token').value;
      byId('token').value = '';
      sync = connect(location.origin, token);
      const snapshot = await sync(null, 'read');
      key = JSON.stringify(['loop-desk-v1', snapshot.session, snapshot.project, snapshot.user]);
      stored = localStorage.getItem(key);
      const local = JSON.parse(stored);
      state = local ? { ...snapshot, drafts: local.drafts, selected: local.selected, layout: local.layout } : snapshot;
    } else if (op === 'draft') {
      save(saveDraft(state, editor.value, base));
      dirty = false;
    } else if (op === 'layout') {
      save(layout(state, byId('layout').value));
    } else if (op === 'select') {
      if (dirty) throw Error('Save your edit before switching drafts');
      save({ ...state, selected: id });
    } else {
      state = await sync(state, op, id);
    }
    render();
    status.textContent = op;
  } catch (error) {
    if (state) {
      byId('drafts').value = state.selected;
      byId('layout').value = state.layout;
    }
    status.textContent = error.message;
  } finally {
    byId('login').disabled = byId('desk').disabled = false;
  }
}

editor.oninput = () => { dirty = true; byId('share').disabled = true; };
byId('connect').onclick = () => run('read');
byId('layout').onchange = () => run('layout');
byId('drafts').onchange = () => run('select', byId('drafts').value);
byId('latest').onclick = () => run('select', '');
for (const op of ['read', 'presence', 'draft', 'share']) byId(op).onclick = () => run(op);
