/** One trusted local writer. Never update the canonical CLI store in place: the
 * released CLI can append an event and fail to advance its graph on interruption.
 * Commit a verified store generation with one pointer rename. Keep old versions. */
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { capture, hash } from './projection.js';

const metadata='.loop-derived-view.json';
interface Paths {scratch:string;store:string;view:string}
interface Head {generation:string;before:string;after:string;graph:string;events:string}
async function pin(path:string) {return hash(await readFile(path));}
async function replace(path:string,data:Buffer|string) {
  const tmp=path+'.'+randomUUID()+'.tmp';
  await writeFile(tmp,data,{flag:'wx',flush:true});
  await rename(tmp,path);
}
export async function currentStore(paths:Paths) {
  const raw=await readFile(join(paths.scratch,'truth-head.json'),'utf8').catch((error:NodeJS.ErrnoException)=>{
    if (error.code!=='ENOENT') throw error;
    return undefined;
  });
  if (raw===undefined) return paths.store;
  const head:Head=JSON.parse(raw);
  if (!/^truth-[a-zA-Z0-9_-]+$/.test(head.generation)) throw Error('E_INVALID_HEAD');
  const dir=join(paths.scratch,head.generation), store=join(dir,'store');
  const checkpoint=await readFile(join(dir,'restored',metadata));
  if (hash(checkpoint)!==head.after || await pin(join(store,'events.jsonl'))!==head.events ||
      await pin(join(store,'graph.json'))!==head.graph) throw Error('E_TRUTH_CHECKPOINT');
  const manifest=join(paths.view,metadata), current=await pin(manifest);
  if (current===head.before) await replace(manifest,checkpoint);
  else if (current!==head.after) throw Error('E_DIVERGENT_VIEW: preserve local changes before rematerializing');
  return store;
}

export async function publish(paths:Paths, current:string, frozen:string, base:string, inventory:Record<string,string>,
  reconcile:(store:string,restored:string)=>Promise<unknown>) {
  const dir=await mkdtemp(join(paths.scratch,'truth-'));
  const store=join(dir,'store'), restored=join(dir,'restored');
  await mkdir(join(store,'blobs'),{recursive:true});
  for (const name of ['graph.json','events.jsonl']) await copyFile(join(current,name),join(store,name));
  for (const hex of await readdir(join(current,'blobs'))) {
    const source=join(current,'blobs',hex);
    if (!/^[0-9a-f]{64}$/.test(hex) || !(await lstat(source)).isFile()) throw Error('E_BLOB_PATH');
    await copyFile(source,join(store,'blobs',hex));
  }
  const result=await reconcile(store,restored);
  const actual=await capture(restored,true);
  if (actual.digest!==(await capture(frozen,true)).digest) throw Error('E_RESTORE_MISMATCH');
  for (const name of new Set([...Object.keys(inventory),...Object.keys(actual.inventory)])) {
    if (name!==metadata && actual.inventory[name]!==inventory[name]) throw Error('E_UNCHECKED_BYTES');
  }
  const head:Head={generation:basename(dir),before:base,after:await pin(join(restored,metadata)),
    graph:await pin(join(store,'graph.json')),events:await pin(join(store,'events.jsonl'))};
  if (await pin(join(paths.view,metadata))!==base || await currentStore(paths)!==current) throw Error('E_CHANGED_BASE');
  await replace(join(paths.scratch,'truth-head.json'),JSON.stringify(head));
  try {await currentStore(paths);}
  catch (e) {throw Error(`E_ALREADY_COMMITTED: reopen the session to restore its manifest: ${String(e)}`);}
  return {store,result};
}
