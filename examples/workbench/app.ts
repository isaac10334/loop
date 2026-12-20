/** Local application. The reviewed host owns execution, not the editable controls. */
import { createDomSurface } from '@loop-kit/host-browser';
import { h } from '@loop-kit/ui';
import { mountRoll } from './roll/index.js';
import { initialRoll, applyRoll } from './roll/domain.js';
import { initialNotes, applyNote, mountNotes } from './notes/index.js';
import { openDocument } from './journal.js';
import './app.css';
import { mountLayout } from './layout.js';
import { mountCloud } from './cloud/panel.js';
import { cloudPort } from './cloud/port.js';

const token = location.hash.slice(1) || sessionStorage.getItem('session');
if (token) sessionStorage.setItem('session', token);
history.replaceState(null,'',location.pathname);
const main = document.querySelector('main')!;
main.innerHTML = `<header class="mast"><strong>◉ &nbsp;Loop <span>Workbench</span></strong><nav aria-label="Tools"><button data-page="checks" aria-pressed="true">Checks</button><button data-page="notes">Notes</button><button data-page="roll">Piano roll</button><button data-page="cloud" hidden>Cloud builds</button></nav><small>LOCAL SESSION</small></header>
<p id="notice" role="status">Reading the task graph…</p>
<section id="checks"><div class="wb-actions"><div><h1>Workspace checks</h1><small id="size"></small></div><div id="commands"></div></div>
<div class="wb-grid"><aside><h2>Task order</h2><ol id="tasks"></ol><h2>Source</h2><select aria-label="Source file" id="file"></select><button id="add">New test</button><h2>Local changes</h2><ul id="changes"></ul><h2>Inputs &amp; authority</h2><details><summary>Inspect pins</summary><pre id="pins"></pre></details></aside>
<div class="wb-code"><div><label for="editor" id="filename">Source</label><button id="save">Save edit</button></div><textarea spellcheck="false" id="editor" autocomplete="off"></textarea><div id="diagnostic" tabindex="0"></div></div></div>
<section id="timeline"><h2>Run history</h2><label>Timeline height <input id="height" type="range" min="100" max="500" step="10"></label><div id="runs"></div></section>
<details id="layout"><summary>Layout providers · inspect &amp; replace</summary>
<p>Change how the ±10 buttons resize each panel. Build a private draft, compare the next step, then approve it. Your source and running checks stay in place.</p><div class="panels"></div></details></section>
<section id="notes" hidden></section><section id="roll" hidden></section><section id="cloud" hidden></section>`;
const el = (id:string) => document.getElementById(id)!;
const file = el('file') as HTMLSelectElement, editor = el('editor') as HTMLTextAreaElement;
let revision = '', path = '', dirty = false, running = false;
const status = (message:unknown) => { el('notice').textContent = String(message); };
async function rpc(op:string, data:Record<string,unknown> = {}, signal?:AbortSignal) {
  const res = await fetch('/operation',{method:'POST',signal,headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({op,...data})});
  const result = await res.json();
  if (!res.ok) throw Error(result.error);
  return result;
}
function action(run:()=>Promise<unknown>) { return () => void run().catch(status); }
let editing = false;
function editAction(run:()=>Promise<unknown>) {
  return action(async()=>{
    if (editing || running) return status('Wait for the current operation first');
    editing = editor.readOnly = file.disabled = true;
    try { await run(); } finally { editing = editor.readOnly = file.disabled = false; }
  });
}
function failedSource(diagnostic:string) {
  // Prefer a compiler location or the test section immediately preceding failure,
  // not the first filename in a report containing successful checks.
  const log=diagnostic.replaceAll('\\','/');
  const files=Array.from(file.options);
  for(const match of log.matchAll(/(?:packages\/workspace|crates\/loop-core)\/[\w./-]+\.(?:rs|ts)(?=:\d+:\d+)/g)) {
    const entry=files.find(o=>o.value===match[0]); if(entry) return entry;
  }
  const upto=log.split(/\n(?:error:|\(fail\))/)[0]!;
  return files.filter(o=>upto.includes(o.value)).sort((a,b)=>upto.lastIndexOf(b.value)-upto.lastIndexOf(a.value))[0];
}
async function load(name:string) {
  if (dirty && !confirm('Discard unsaved changes?')) {file.value=path;return;}
  const data = await rpc('open',{path:name});
  if (data.revision!==revision) {file.value=path;throw Error('Inputs changed · reload to inspect the full change list');}
  path=name; file.value=name; editor.value=data.text; dirty=false;
  el('filename').textContent=path;
}
function display(data:Awaited<ReturnType<typeof rpc>>) {
  const runs=el('runs'); runs.replaceChildren();
  for (const run of data.history) {
    const line=document.createElement('div'); line.className='wb-line';
    const title=document.createElement('strong'); title.textContent=`${run.status} · ${run.revision.slice(7,15)}`;
    line.append(title);
    for (const span of run.spans) {
      const chip=document.createElement('span');
      const elapsed=(span.ended ?? Date.now())-span.started;
      chip.textContent=`${span.label} · ${(elapsed/1000).toFixed(2)}s`;
      chip.style.flexGrow=String(Math.max(1,elapsed)); line.append(chip);
    }
    runs.append(line);
  }
  const last=data.history[0]; running=last?.status==='running';
  el('diagnostic').textContent=last?.error ?? (last?.status==='passed' && last.receipt ? `Verified ${last.receipt.tasks.length} fresh checks · ${last.receipt.receiptDigest}` : '');
  if (last && last.revision!==revision) {
    el('diagnostic').textContent='Earlier revision · run checks on the current inputs';
  } else if (last?.error) {
    const selected = failedSource(last.error);
    if (selected) {
      const jump=document.createElement('button'); jump.textContent='Open failed source';
      jump.onclick=editAction(async()=>{await load(selected.value);editor.focus();}); el('diagnostic').prepend(jump);
    }
  }
}
async function inspect() {
  const data=await rpc('inspect');
  document.querySelector<HTMLButtonElement>('[data-page=cloud]')!.hidden=!data.compiler;
  revision=data.revision;
  el('size').textContent=`${data.bytes.toLocaleString()} bytes · offline · ${revision.slice(7,19)}`;
  el('pins').textContent=JSON.stringify({base:data.base,pins:data.pins,tools:data.tools,plan:data.plan,changes:data.changes},null,2);
  el('changes').replaceChildren();
  for(const change of data.changes){
    const item=document.createElement('li');
    item.textContent=`${!change.after?'Deleted':change.before?'Edited':'Added'} · ${change.path}`;
    el('changes').append(item);
  }
  if(!data.changes.length) el('changes').textContent='No pending edits';
  el('tasks').replaceChildren();
  for(const id of data.plan.order) {
    const node=data.plan.tasks[id]; const item=document.createElement('li');
    item.textContent=`${node.toolId} ${node.args.join(' ')}`;item.title=node.description;el('tasks').append(item);
  }
  file.replaceChildren(...data.files.map((name:string)=>new Option(name,name)));
  await load(path || data.files.find((name:string)=>name.endsWith('.test.ts')) || data.files[0]);
  display(data); status('Workspace ready');
}
file.onchange=editAction(()=>load(file.value));
editor.oninput=()=>{ dirty=true;status('Unsaved draft'); };
el('add').onclick=()=>{
  if(editing || dirty) return status('Save or discard the draft first');
  const name=prompt('New test name (lowercase, digits and hyphens)','discovery');
  if(!name || !/^[a-z][a-z0-9-]*$/.test(name)) return;
  const next=`packages/workspace/${name}.test.ts`;
  if(Array.from(file.options).some(o=>o.value===next)) return status('That file already exists');
  path=next; el('filename').textContent=path; file.value='';
  editor.value=`import { test, expect } from 'bun:test';\n\ntest('${name}', () => {\n  expect(41).toBe(42);\n});\n`;
  dirty=true;editor.focus();status('Draft test · save before running');
};
el('save').onclick=editAction(async()=>{
  if (!dirty) return;
  const text=editor.value;
  const saved=await rpc('save',{revision,path,text}); revision=saved.revision;
  if(editor.value!==text) return status('Earlier draft saved; newer edits pending');
  dirty=false;await inspect();status('Saved locally · run checks to review');
});
const commands=createDomSurface({root:el('commands')});
commands.render({revision:0,root:h('row',{key:'actions'},...['Run checks','Cancel','Reconcile'].map((text,i)=>h('button',{key:['run','cancel','reconcile'][i]!,text,label:text})))});
async function observe() {
  for(;;){
    const event=await commands.nextEvent(); if(!event) break;
    try {
      if(event.key==='cancel'){await rpc('cancel');continue;}
      if(dirty || running || editing) { status('Save the draft and wait for the current run first'); continue; }
      if(event.key==='reconcile') {
        if(!confirm('Record all changes from this verified view in local history?')) continue;
        await rpc('reconcile',{revision});await inspect();status('Reconciled local revision');
      } else if(event.key==='run') {
        await rpc('run',{revision});running=true;status('Checking frozen inputs…');
      }
    } catch(error) {status(error);}
  }
}
const mounted=new Map<string,()=>void>();
mounted.set('layout',mountLayout(el('layout').querySelector('.panels')!,rpc));
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-page]')) {
  button.onclick=action(async()=>{
    const page=button.dataset.page!;
    if(page!=='checks' && !mounted.has(page)) {
      button.disabled=true;
      try {
        if(page==='cloud') {
          mounted.set(page,mountCloud(el(page),cloudPort((command,signal)=>rpc('cloud',command,signal))));
        } else if(page==='roll') {
          const doc=await openDocument('phrase',initialRoll(),applyRoll);
          const view=mountRoll(el(page),{document:doc}); mounted.set(page,()=>{view.dispose();doc.dispose();});
        } else {
          const doc=await openDocument('notes',initialNotes(),applyNote);
          const view=mountNotes(el(page),{document:doc}); mounted.set(page,()=>{view.dispose();doc.dispose();});
        }
      } finally {button.disabled=false;}
    }
    for(const tab of document.querySelectorAll<HTMLButtonElement>('[data-page]')) {
      tab.setAttribute('aria-pressed',String(tab===button)); el(tab.dataset.page!).hidden=tab!==button;
    }
  });
}
let polling=false;
const timer=setInterval(async()=>{
  if(!running || polling) return;
  polling=true;
  try {const data=await rpc('status');display(data); if(!running) status(`Checks ${data.history[0]?.status}`);}
  catch(error){status(error);} finally {polling=false;}
},400);
addEventListener('pagehide',()=>{clearInterval(timer);commands.dispose();for(const stop of mounted.values())stop();},{once:true});
void inspect().then(observe).catch(status);
