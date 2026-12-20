import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentStore, publish } from './publication.js';
import { hash } from './projection.js';

const metadata='.loop-derived-view.json';
async function create(root:string) {
  for (const sub of ['crates','packages']) await mkdir(join(root,sub),{recursive:true});
  await writeFile(join(root,metadata),'after');
  await writeFile(join(root,'packages','test.ts'),'checked');
}

test('a torn graph is not visible, and a committed pointer repairs only its parent manifest',async()=>{
  const scratch=await mkdtemp(join(tmpdir(),'loop-commit-'));
  const store=join(scratch,'store'),view=join(scratch,'view'),frozen=join(scratch,'accepted');
  const paths={scratch,store,view};
  await mkdir(join(store,'blobs'),{recursive:true});
  await writeFile(join(store,'graph.json'),'graph 1');
  await writeFile(join(store,'events.jsonl'),'event 1');
  await create(view);await create(frozen);
  const manifest=join(view,metadata);
  await writeFile(manifest,'before');
  const commit=(next:(store:string,restored:string)=>Promise<void>)=>publish(paths,store,frozen,hash('before'),{'packages/test.ts':hash('checked')},next);
  await expect(commit(async next=>{
    await writeFile(join(next,'events.jsonl'),'event 2');throw Error('graph locked');
  })).rejects.toThrow('graph locked');
  expect(await currentStore(paths)).toBe(store);
  expect(await readFile(join(store,'events.jsonl'),'utf8')).toBe('event 1');
  await expect(commit(async (_,restored)=>{
    await create(restored);await writeFile(join(restored,'packages','test.ts'),'wrong');
  })).rejects.toThrow('E_RESTORE_MISMATCH');
  await expect(commit(async (_,restored)=>{
    await create(restored);
    for(const dir of [restored,frozen]) await writeFile(join(dir,'packages','test.ts'),'substituted');
  })).rejects.toThrow('E_UNCHECKED_BYTES');
  await create(frozen);
  const head=await commit(async (next,restored)=>{
    await writeFile(join(next,'graph.json'),'graph 2');
    await writeFile(join(next,'events.jsonl'),'event 2');
    await create(restored);
    await writeFile(join(view,'packages','test.ts'),'concurrent');
  });
  expect(head.store).not.toBe(store);
  await writeFile(manifest,'before');
  expect(await currentStore(paths)).toBe(head.store);
  expect(await readFile(manifest,'utf8')).toBe('after');
  expect(await readFile(join(view,'packages','test.ts'),'utf8')).toBe('concurrent');
  await writeFile(manifest,'other');
  await expect(currentStore(paths)).rejects.toThrow('E_DIVERGENT_VIEW');
  await writeFile(join(head.store,'graph.json'),'tampered');
  await expect(currentStore(paths)).rejects.toThrow('E_TRUTH_CHECKPOINT');
});
