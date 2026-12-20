/** Trusted, single-writer workbench session. No argv, tool, cache or absolute file from the page. */
import { readFile, writeFile, rename, lstat, readdir, mkdir, mkdtemp } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { capture, hash, project } from './projection.js';
import { currentStore, publish } from './publication.js';

export interface Configuration {
  view: string; store: string; scratch: string; runner: string; planner: string;
  manifest: string; cache: string; cargo: string; legacy: boolean;
  expected: Record<'runner'|'planner'|'manifest'|'cargo',string>;
}
export type Request = {op:'inspect'|'status'|'cancel'} | {op:'open'; path:string} |
  {op:'save'; path:string; text:string; revision:string} | {op:'run'|'reconcile'; revision:string};
type Span = {label:string; started:number; ended?:number};
interface Attempt { id:string; revision:string; status:'running'|'passed'|'failed'|'cancelled'; spans:Span[]; error?:string; receipt?:unknown }

async function invoke(argv: string[], signal?: AbortSignal) {
  const child = Bun.spawn(argv, {stdin:'ignore',stdout:'pipe',stderr:'pipe',signal});
  const [code, out, err] = await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
  if (code !== 0) throw Error(err.slice(0, 16384) || `exit ${code}`);
  return JSON.parse(out);
}

const editable = /^(?:packages\/workspace\/(?:[\w.-]+\/)*[\w.-]+\.ts|crates\/loop-core\/src\/(?:[\w.-]+\/)*[\w.-]+\.rs)$/;
function select(name: string) {
  if (typeof name !== 'string' || !editable.test(name) || name.split('/').some(x=>x.startsWith('.') || x.endsWith('.') || /^(target|node_modules|out)$/i.test(x))) throw Error('E_SOURCE_PATH');
}

/** Released CAS writes skip occupied paths, even on revert. Verify any bytes that
 * will be reused. Missing changed blobs will be created by the CLI itself. */
export async function checkStore(store:string,inventory:Record<string,string>) {
  for (const pin of new Set(Object.values(inventory))) {
    if (!/^sha256:[a-f0-9]{64}$/.test(pin)) throw Error('E_INVALID_PIN');
    const file=join(store,'blobs',pin.slice(7));
    const stat=await lstat(file).catch((error:NodeJS.ErrnoException)=>{if (error.code!=='ENOENT') throw error;return undefined;});
    if (stat && (!stat.isFile() || hash(await readFile(file))!==pin)) throw Error(`E_TRUTH_BLOB_TAMPERED: ${pin}`);
  }
}

export async function openSession(config: Configuration) {
  const {view, runner, planner, manifest, cache, cargo, legacy} = config;
  let store=await currentStore(config);
  const digest = async (path:string) => hash(await readFile(path));
  const pins = {...config.expected};
  await verifyPins();
  const args = ['--planner',planner,'--planner-sha256',pins.planner,'--js-runtime',legacy?'bun-legacy':'bun','--json'];
  const {plan} = await invoke([runner,'plan',...args,'--workspace',view]);
  const tools = JSON.parse(await readFile(manifest,'utf8')).tools;
  if (tools.cargo.binarySha256 !== pins.cargo) throw Error('E_CARGO_PIN');
  // Historical reports are display-only. A fresh, verified attempt in this
  // process is the sole authorization to reconcile a view.
  const history: Attempt[] = [];
  const reports=(await readdir(config.scratch)).filter(n=>/^run-\d+-[a-f0-9-]+\.json$/.test(n)).sort().reverse().slice(0,32);
  for(const name of reports) {
    try {
      const path=join(config.scratch,name);
      const stat=await lstat(path);
      if (!stat.isFile() || stat.size>1024*1024) throw Error('E_REPORT_SIZE');
      const entry=JSON.parse(await readFile(path,'utf8')) as Attempt;
      if (typeof entry.id!=='string' || typeof entry.revision!=='string' || !Array.isArray(entry.spans) ||
          !entry.spans.every(x=>typeof x?.label==='string' && Number.isFinite(x.started)) ||
          !['passed','failed','running','cancelled'].includes(entry.status)) throw Error('E_BAD_REPORT');
      if(entry.status==='running') {entry.status='failed';entry.error='Interrupted before verification';}
      if(entry.status==='passed') {entry.receipt=undefined;entry.error='Past result · run again to verify this session';}
      history.push(entry);
    } catch {
      history.push({id:name,status:'failed',revision:'unknown',error:`Unreadable report preserved: ${name}`,spans:[]});
    }
  }
  let active:Promise<void> | undefined;
  let verified:string | undefined;
  let controller: AbortController | undefined;
  let locked = false;
  async function version() {
    const full = await capture(view, true);
    const metadata = '.loop-derived-view.json';
    const base = full.inventory[metadata];
    if (!base) throw Error('E_VIEW_MANIFEST');
    const manifest = JSON.parse(full.files[metadata]!.toString());
    if (manifest.selectedNodes?.[0]!=='package:workspace') throw Error('E_VIEW_OWNER');
    const before = manifest.files as Record<string,string>;
    const changes: {path:string; before?:string; after?:string}[] = [];
    for (const name of new Set([...Object.keys(before), ...Object.keys(full.inventory)])) {
      if (name === metadata || before[name] === full.inventory[name]) continue;
      // Reconciliation scans the entire view. Refuse hidden edits or changes to
      // tools, manifests and contracts that were not checked by this session.
      select(name);
      // The released reconciler assigns additions to the first selected node.
      if (!before[name] && !name.startsWith('packages/workspace/')) throw Error(`E_ADD_OWNER: ${name}`);
      changes.push({path:name,before:before[name],after:full.inventory[name]});
    }
    const source = await capture(view);
    for (const [name, sha] of Object.entries(source.inventory)) {
      if (full.inventory[name] !== sha) throw Error('E_STALE_INPUT');
    }
    for (const name of Object.keys(full.inventory)) {
      if (editable.test(name) && !(name in source.inventory)) throw Error('E_STALE_INPUT');
    }
    return {source, full, base, changes, revision: hash(JSON.stringify([full.digest,source.digest,plan.graphDigest,pins]))};
  }
  async function verifyPins() {
    for (const key of ['runner','planner','manifest','cargo'] as const) {
      if (await digest(config[key]) !== pins[key]) throw Error(`E_TOOL_CHANGED: ${key}`);
    }
  }
  async function execute(run:Attempt, source:Awaited<ReturnType<typeof capture>>, signal:AbortSignal) {
    async function span<T>(label:string, operation:()=>Promise<T>) {
      signal.throwIfAborted();
      const event:Span = {label, started:Date.now()};
      run.spans.push(event);
      try { return await operation(); } finally { event.ended = Date.now(); }
    }
    const path=join(config.scratch,`run-${Date.now()}-${run.id}.json`);
    try {
      await writeFile(path,JSON.stringify(run),{flag:'wx'});
      const build = await span('Project locked closure',()=>project(source,config.scratch,cargo,signal));
      const planFile = join(build.root,'plan.json'), receiptFile = join(build.root,'receipt.json');
      const receipt = await span('Execute DAG',()=>invoke([runner,'dag','run',...args,'--workspace',build.root,
        '--manifest',manifest,'--cache-dir',cache,'--offline','--plan-out',planFile,'--receipt-out',receiptFile],signal));
      await span('Verify results',async ()=>{
        await verifyPins();
        if (receipt.graphDigest !== plan.graphDigest || receipt.plannerSha256 !== pins.planner ||
            receipt.tasks.some((task:{cacheHit:boolean;cancelled:boolean;exitCode:number})=>task.cacheHit || task.cancelled || task.exitCode !== 0)) throw Error('E_UNVERIFIED_RUN');
        const verified=await invoke([runner,'dag','verify','--workspace',build.root,'--plan',planFile,'--receipt',receiptFile,'--json'],signal);
        if (verified.verified!==true || verified.graphDigest!==plan.graphDigest || verified.receiptDigest!==receipt.receiptDigest ||
            verified.tasks!==plan.order.length || receipt.tasks.length!==plan.order.length ||
            receipt.tasks.some((task:{taskId:string},index:number)=>task.taskId!==plan.order[index])) throw Error('E_VERIFIER_MISMATCH');
        if ((await capture(build.root)).digest !== build.digest || (await version()).revision !== run.revision ||
            await digest(join(build.root,'loop-attempt.json'))!==build.marker ||
            await digest(join(build.root,'rust-toolchain.toml'))!==build.toolchain) throw Error('E_STALE_INPUT');
      });
      signal.throwIfAborted();
      run.receipt = receipt;
    } catch (err) {
      run.status = signal.aborted ? 'cancelled' : 'failed';
      run.error = signal.aborted ? 'Cancelled' : String(err);
    } finally {
      try {
        const temp = path+'.pending';
        const status=run.status==='running' ? 'passed' : run.status;
        await writeFile(temp,JSON.stringify({...run,status}),{flag:'wx'});
        await rename(temp,path);
        if (status==='passed') {
          if (signal.aborted) {run.status='cancelled';run.error='Cancelled before publication';}
          else {run.status='passed'; verified=run.id;}
        }
      } catch (err) { run.status='failed';run.error=`E_REPORT: ${String(err)}`; }
      controller = undefined;
    }
  }
  async function handle(request:Request):Promise<unknown> {
    if (request.op === 'status') return {history};
    if (request.op === 'cancel') { controller?.abort(); return {requested:Boolean(controller)}; }
    if (locked) throw Error('E_BUSY');
    locked = true;
    try {
      const {source,full,base,changes,revision} = await version();
      if (request.op === 'inspect') return {revision,base,changes,store,plan,pins,tools,history,files:Object.keys(source.files).filter(name=>editable.test(name)),bytes:source.bytes};
      if (request.op === 'open') {
        select(request.path);
        const data = source.files[request.path];
        if (!data) throw Error('E_UNKNOWN_FILE');
        return {revision,text:new TextDecoder('utf8',{fatal:true}).decode(data)};
      }
      if (!('revision' in request) || request.revision !== revision) throw Error('E_STALE_HEAD: inspect changes before retrying');
      if (request.op === 'save') {
        select(request.path);
        const path = join(view,request.path);
        if (typeof request.text !== 'string' || Buffer.byteLength(request.text)>524288) throw Error('E_SOURCE_SIZE');
        if (!source.files[request.path]) {
          if (!/^packages\/workspace\/[a-z][a-z0-9-]*\.test\.ts$/.test(request.path)) throw Error('E_CREATE_PATH');
          await writeFile(path,request.text,{flag:'wx'});
        } else {
          const pending = join(view, `.edit-${randomUUID()}`);
          await writeFile(pending,request.text,{flag:'wx'});
          if (!(await lstat(path)).isFile() || await digest(path)!==source.inventory[request.path]) throw Error('E_STALE_FILE');
          await rename(pending,path);
        }
        return {revision:(await version()).revision};
      }
      if (controller) throw Error('E_RUNNING');
      await verifyPins();
      if (request.op === 'run') {
        controller = new AbortController();
        const run:Attempt = {id:randomUUID(),revision,status:'running',spans:[]};
        history.unshift(run);
        if (history.length>32) history.pop();
        verified=undefined;
        active=execute(run,source,controller.signal);
        return {id:run.id};
      }
      if (request.op === 'reconcile') {
        const last = history[0];
        if (last?.status !== 'passed' || last.id !== verified || last.revision !== revision) throw Error('E_VERIFY_FIRST');
        // Neither runner accepts an expected inventory on reconcile. Don't let
        // a second scan of the mutable view substitute an unchecked source.
        await checkStore(store,full.inventory);
        const frozen=await mkdtemp(join(config.scratch,'accepted-'));
        for (const [name,bytes] of Object.entries(full.files)) {
          const path=join(frozen,name);
          await mkdir(dirname(path),{recursive:true});
          await writeFile(path,bytes,{flag:'wx'});
        }
        if ((await capture(frozen,true)).digest!==full.digest || (await version()).revision!==revision) throw Error('E_STALE_INPUT');
        verified=undefined;
        const accepted=await publish(config,store,frozen,base,full.inventory,async(next,restored)=>{
          const result=await invoke([runner,'workspace','reconcile','--view',frozen,'--store',next,'--json']);
          await invoke([runner,'workspace','materialize','--store',next,'--nodes','package:workspace,crate:loop-core','--dest',restored,'--json']);
          return result;
        });
        store=accepted.store;
        return accepted.result;
      }
      throw Error('E_OPERATION');
    } finally { locked = false; }
  }
  return Object.assign(handle,{async join(){await active;return history[0];}});
}
