import { acquireValidator, installValidator, pins } from '../../tooling/offline-moonbit/provider.mjs';
import { builds } from './builds.mjs';
import { sourceEditor, sourcePane } from './source.js';
import './app.css';

document.querySelector('main')!.innerHTML = `<header class="mast"><strong>◉ Loop <span>Workbench</span></strong>
<span id="offline" role="status">Preparing offline editor…</span></header>
<section id="checks">
<div class="wb-actions"><div><h1>MoonBit validator</h1><span id="saved"></span></div>
<div><button id="build">Build and run</button><button id="cancel" disabled>Cancel</button>
<button id="export" disabled>Export for CLI</button></div></div>
<p id="notice" role="status">Write check and a helper, then build to run check(count).</p>
<div class="wb-grid"><aside>
<h2><label for="file">Source file</label></h2><select id="file"><option>check.mbt</option><option>helper.mbt</option></select>
<p><label>Count <input id="count" type="number" min="0" max="4294967295" required value="5"></label></p>
<details><summary>Example source</summary>
<p>check.mbt</p><pre>pub fn check(count : UInt) -> UInt {
  adjust(count)
}</pre>
<p>helper.mbt</p><pre>fn adjust(x : UInt) -> UInt {
  x + 1U
}</pre></details>
<h2>Local compiler</h2>
<p>Choose the pinned files across folders. Use only tools you have permission to cache in this browser.</p>
<label>Add files <input type="file" id="inputs" multiple></label>
<p role="status" id="installation">Build uses the cached tools if installed.</p>
<details><summary>Required files and SHA-256</summary><ol id="required"></ol></details>
</aside>${sourcePane('<span>MoonBit · wasm</span>')}</div></section>`;

const { file, editor, diagnostic, show } = sourceEditor();
const el = (id: string) => document.getElementById(id)!;
const button = (id: string) => el(id) as HTMLButtonElement;
const count = el('count') as HTMLInputElement;
const picker = el('inputs') as HTMLInputElement;
const jobs = builds(acquireValidator);
const key = 'loop-validator-draft-v1';
const draft = { source: '', helper: '', count: '5' };
const field = () => file.value === 'check.mbt' ? 'source' : 'helper';
editor.maxLength = 64000;
diagnostic.setAttribute('role', 'status');

async function prepare() {
  if (!navigator.serviceWorker.controller) {
    const registration = await navigator.serviceWorker.register('./sw.js');
    // ready never rejects, even if installation fails while caching the shell.
    const worker = registration.active ?? registration.waiting ?? registration.installing;
    if (!worker) throw Error('No editor worker. Reload with Workbench running.');
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        if (worker.state === 'activated') resolve();
        else if (worker.state === 'redundant') reject(Error('Editor cache failed. Reload with Workbench running.'));
        else return;
        worker.removeEventListener('statechange', check);
      };
      worker.addEventListener('statechange', check);
      check();
    });
  }
  el('offline').textContent = 'Ready offline · bookmark this page';
}
void prepare().catch(error => { el('offline').textContent = 'Offline setup failed · ' + error; });

try {
  const stored = localStorage.getItem(key);
  if (stored) {
    const { source, helper, count: value } = JSON.parse(stored);
    if (![source, helper, value].every(s => typeof s === 'string' && s.length <= editor.maxLength))
      throw Error('Invalid stored draft');
    Object.assign(draft, { source, helper, count: value });
    count.value = value;
    el('saved').textContent = 'Reopened local draft';
  }
} catch (error) { el('saved').textContent = 'Could not reopen · ' + error; }
show(file.value, draft.source);
file.onchange = () => show(file.value, draft[field()]);

let download: string | undefined;
function invalidate(message: string) {
  jobs.cancel();
  if (download) URL.revokeObjectURL(download);
  download = undefined;
  button('export').disabled = button('cancel').disabled = true;
  button('build').disabled = false;
  diagnostic.replaceChildren();
  el('notice').textContent = message;
}
function edit() {
  invalidate('Draft changed · build to run');
  draft[field()] = editor.value;
  draft.count = count.value;
  try {
    localStorage.setItem(key, JSON.stringify(draft));
    el('saved').textContent = 'Saved in this browser';
  } catch (error) { el('saved').textContent = 'Unsaved · ' + error; }
}
editor.oninput = count.oninput = edit;
button('cancel').onclick = () => invalidate('Cancelled');
addEventListener('pagehide', () => invalidate('Build to run'));

const files = new Map<string, File>();
function requirements() {
  el('required').replaceChildren(...Object.entries(pins).map(([name, hash]) => {
    const item = document.createElement('li');
    item.textContent = (files.has(name) ? 'Selected · ' : '') + name + ' · ' + hash;
    return item;
  }));
}
requirements();
picker.onchange = async () => {
  const selected = Array.from(picker.files ?? []);
  picker.value = '';
  const status = el('installation');
  const unexpected = selected.find(f => !Object.hasOwn(pins, f.name));
  if (unexpected) { status.textContent = 'Unexpected file · ' + unexpected.name; return; }
  for (const f of selected) files.set(f.name, f);
  requirements();
  const missing = Object.keys(pins).length - files.size;
  if (missing) { status.textContent = missing + ' files remaining'; return; }
  picker.disabled = true;
  status.textContent = 'Verifying files…';
  try {
    const size = await installValidator(files.values());
    files.clear();
    requirements();
    status.textContent = 'Installed · ' + size.toLocaleString() + ' bytes';
  } catch (error) { status.textContent = 'Choose replacement files · ' + error; }
  finally { picker.disabled = false; }
};

function report({ path, loc, message }: { path: string; loc: string; message: string }) {
  const name = path.split('/').pop()!;
  const text = name + ':' + loc + ' ' + message;
  if (!['check.mbt', 'helper.mbt'].includes(name)) { diagnostic.append(text + '\n'); return; }
  const jump = document.createElement('button');
  jump.textContent = text;
  jump.onclick = () => show(name, name === 'check.mbt' ? draft.source : draft.helper, parseInt(loc, 10));
  diagnostic.append(jump);
}

button('build').onclick = async () => {
  invalidate('Verifying cached tools…');
  if (!count.reportValidity() || !draft.source.trim() || !draft.helper.trim()) {
    el('notice').textContent = 'Enter both files and a valid unsigned count';
    return;
  }
  button('build').disabled = true;
  button('cancel').disabled = false;
  const input = { source: draft.source, helper: draft.helper, count: count.valueAsNumber };
  const result = await jobs.run(input, () => { el('notice').textContent = 'Compiling…'; });
  if (!result) return;
  button('build').disabled = false;
  button('cancel').disabled = true;
  if (result.error || result.diagnostics) {
    el('notice').textContent = 'Failed · ' + (result.error ?? 'Review compiler diagnostics');
    result.diagnostics?.forEach(report);
    return;
  }
  const { value, sha256, component, bindings } = result;
  el('notice').textContent = 'Ran check(' + input.count + ') → ' + value;
  diagnostic.textContent = 'Component SHA-256 · ' + sha256;
  const project = { format: 'loop-validator-v1', ...input, bindings, pins, component, sha256, value };
  download = URL.createObjectURL(new Blob([JSON.stringify(project)], { type: 'application/json' }));
  button('export').disabled = false;
};
button('export').onclick = () => {
  if (!download) return;
  const link = document.createElement('a');
  link.href = download;
  link.download = 'validator.json';
  link.click();
};
