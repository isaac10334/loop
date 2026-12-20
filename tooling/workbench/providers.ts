/** Trusted local manager. Only the host holds the release store and executable paths.
 * A worker can return a number; it has no route to this session's bearer or DB. */
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { buildGuest, guestSource, runWasmtime, type GuestArtifact } from '../workbench-guests/build.js';
import { hash } from './projection.js';
import type { Configuration } from './session.js';

export type Panel = 'history' | 'source';
export interface Snapshot {
  panel:Panel; head:number; generation:number; px:number; revoked:boolean;
  release:string|null; previous:string|null; orphan?:Draft;
}
interface Draft { base:number; release:string; preview:number; elapsed:number; rollback:boolean }
export type Control = {panel:Panel} & (
  | {action:'inspect'} | {action:'source'; language:'rust'|'typescript'; gain:1|2}
  | {action:'compile'; head:number; language:'rust'|'typescript'; gain:1|2; sourceDigest:string; paired?:{id:string;digest:string}}
  | {action:'download'; release:string}
  | {action:'rollback'|'cancel'|'revoke'|'restore'; head:number}
  | {action:'activate'; head:number; release:string; preview:number}
  | {action:'resize'; head:number; px:number}
  | {action:'adjust'; head:number; delta:number; result:number}
);
const request = (base:number,delta:number) => ({op:'interpret' as const,base,delta});
function bounds(panel:Panel,value:number) {
  if (!Number.isSafeInteger(value) || value < (panel==='source'?310:100) || value > (panel==='source'?800:500)) throw Error('E_LAYOUT_BOUNDS');
  return value;
}

type PairedOutput=(source:string,receipt:{id:string;digest:string},signal:AbortSignal)=>Promise<GuestArtifact>;
export function openProviders(config:Pick<Configuration,'scratch'|'runner'|'expected'>,pairedOutput?:PairedOutput) {
  const root=join(config.scratch,'providers');
  const db=new Database(join(config.scratch,'layout.sqlite'),{create:true,strict:true});
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS releases(id TEXT PRIMARY KEY, artifact TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS journal(panel TEXT, head INTEGER, kind TEXT, snapshot TEXT NOT NULL, PRIMARY KEY(panel,head));
    CREATE TABLE IF NOT EXISTS staging(panel TEXT PRIMARY KEY, draft TEXT NOT NULL);`);
  const builds = new Map<Panel,{controller:AbortController; task:Promise<void>}>();
  const errors = new Map<Panel,string>();
  let stopped=false;
  const read=db.query<{snapshot:string},[Panel]>('SELECT snapshot FROM journal WHERE panel=? ORDER BY head DESC LIMIT 1');
  const staged=db.query<{draft:string},[Panel]>('SELECT draft FROM staging WHERE panel=?');
  const get=db.query<{artifact:string},[string]>('SELECT artifact FROM releases WHERE id=?');
  function state(panel:Panel):Snapshot {
    const row=read.get(panel);
    if (!row) return {panel,head:0,generation:0,px:panel==='source'?360:150,revoked:false,release:null,previous:null};
    const value=JSON.parse(row.snapshot) as Snapshot;
    if (value.panel!==panel || !Number.isSafeInteger(value.generation) || !Number.isSafeInteger(value.head) || typeof value.revoked!=='boolean') throw Error('E_CHECKPOINT');
    bounds(panel,value.px);
    return value;
  }
  function draft(panel:Panel):Draft|undefined {
    const row=staged.get(panel);
    return row ? JSON.parse(row.draft) : undefined;
  }
  function load(id:string):GuestArtifact {
    const row=get.get(id);
    if (!row || hash(row.artifact)!==id) throw Error('E_RELEASE_PIN');
    return JSON.parse(row.artifact);
  }
  function requireHead(panel:Panel,head:number) {
    const current=state(panel);
    if (head!==current.head) throw Error('E_STALE_LAYOUT: reopen the panel');
    return current;
  }
  function discard(panel:Panel) { db.run('DELETE FROM staging WHERE panel=?',[panel]); }
  function put(panel:Panel,value:Draft) {
    db.run('INSERT OR REPLACE INTO staging VALUES(?,?)',[panel,JSON.stringify(value)]);
  }
  function append(kind:string,current:Snapshot,patch:Partial<Snapshot>) {
    const next={...current,...patch,head:current.head+1};
    db.run('INSERT INTO journal VALUES(?,?,?,?)',[next.panel,next.head,kind,JSON.stringify(next)]);
    discard(next.panel);
    return next;
  }
  async function compile(c:Extract<Control,{action:'compile'}>,signal:AbortSignal) {
    const started=performance.now();
    const source=await guestSource(c.language,c.gain);
    if (hash(source)!==c.sourceDigest) throw Error('E_SOURCE_PIN');
    if (c.paired!==undefined && (!c.paired || !pairedOutput)) throw Error('E_PAIR_DISABLED');
    const artifact=c.paired ? await pairedOutput!(source,c.paired,signal) :
      await buildGuest({root,language:c.language,gain:c.gain,signal,expectedSource:source});
    signal.throwIfAborted();
    if (artifact.source!==source || artifact.imports.length || hash(await readFile(config.runner))!==config.expected.runner) throw Error('E_BUILD_PIN');
    const base=requireHead(c.panel,c.head);
    const native=await runWasmtime({root,cli:config.runner,signal},artifact,request(base.px,10));
    if (native.value!==base.px+c.gain*10) throw Error('E_NATIVE_PREVIEW');
    const bytes=JSON.stringify(artifact), release=hash(bytes);
    signal.throwIfAborted();
    db.transaction(()=>{
      if (requireHead(c.panel,c.head).revoked) throw Error('E_REVOKED');
      db.run('INSERT OR IGNORE INTO releases VALUES(?,?)',[release,bytes]);
      load(release);
      put(c.panel,{base:c.head,release,preview:native.value,elapsed:performance.now()-started,rollback:false});
    }).immediate();
  }
  function change(c:Exclude<Control,{action:'inspect'|'source'|'download'|'compile'}>) {
    const {panel}=c;
    const current=requireHead(panel,c.head);
    const generation=current.generation+1;
    if (c.action==='revoke' || c.action==='restore') {
      if (current.revoked===(c.action==='revoke')) throw Error('E_GRANT_STATE');
      // Retain identity for inspection only; orphaned drafts cannot be activated.
      return append(c.action,current,{generation,revoked:c.action==='revoke',orphan:draft(panel)??current.orphan});
    }
    // Host recovery controls do not invoke or restore a revoked provider.
    if (c.action==='resize' && panel==='history') return append('resize',current,{px:bounds(panel,c.px)});
    if (current.revoked) throw Error('E_REVOKED');
    if (c.action==='cancel') return append('discard',current,{});
    if (c.action==='adjust') {
      if (![10,-10].includes(c.delta) || !current.release) throw Error('E_LAYOUT_DELTA');
      const value=current.px+c.delta*load(current.release).gain;
      if (value!==c.result) throw Error('E_PROPOSAL');
      return append(c.action,current,{px:bounds(panel,value)});
    }
    if (builds.has(panel)) throw Error('E_COMPILING');
    if (c.action==='rollback' && current.previous) {
      const prior=load(current.previous);
      put(panel,{base:c.head,release:current.previous,preview:current.px+prior.gain*10,elapsed:0,rollback:true});
      return current;
    }
    if (c.action!=='activate') throw Error('E_NO_PREVIOUS_RELEASE');
    const stage=draft(panel);
    if (!stage || stage.base!==c.head || stage.release!==c.release || stage.preview!==c.preview) throw Error('E_APPROVAL');
    const replacement=load(stage.release);
    if (stage.preview!==current.px+10*replacement.gain || replacement.imports.length || (current.release && load(current.release).worldDigest!==replacement.worldDigest)) throw Error('E_MIGRATION');
    // Layout v1 → v1: preserve the validated host checkpoint, never guest memory.
    return append(stage.rollback?'rollback':'switch',current,{generation,release:stage.release,previous:current.release});
  }
  async function handle(c:Control) {
    if (stopped) throw Error('E_CLOSED');
    const {panel}=c;
    if (panel!=='source' && panel!=='history') throw Error('E_PANEL');
    if (c.action==='source') {
      const source=await guestSource(c.language,c.gain);
      return {source,sourceDigest:hash(source)};
    }
    if (c.action==='inspect') return {state:state(panel),paired:!!pairedOutput,draft:draft(panel),building:builds.has(panel),error:errors.get(panel),
      events:db.query('SELECT head,kind FROM journal WHERE panel=? ORDER BY head DESC LIMIT 16').all(panel)};
    if (c.action==='download') {
      const current=state(panel);
      if (current.revoked || !c.release || ![current.release,draft(panel)?.release].includes(c.release)) throw Error('E_DENIED');
      return load(c.release);
    }
    if (c.action==='compile') {
      if (builds.has(panel)) throw Error('E_COMPILING');
      if (requireHead(panel,c.head).revoked) throw Error('E_REVOKED');
      const controller=new AbortController();
      errors.delete(panel);
      discard(panel);
      const task=compile(c,controller.signal).catch(e=>{if (!controller.signal.aborted) errors.set(panel,String(e).slice(-1024));}).finally(()=>builds.delete(panel));
      builds.set(panel,{controller,task});
      return {building:true};
    }
    const result=db.transaction(()=>change(c)).immediate();
    builds.get(panel)?.controller.abort();
    errors.delete(panel);
    return result;
  }
  return Object.assign(handle,{async close(){
    if (stopped) return;
    stopped=true;
    for (const build of builds.values()) build.controller.abort();
    await Promise.all([...builds.values()].map(b=>b.task));
    db.close();
  }});
}
