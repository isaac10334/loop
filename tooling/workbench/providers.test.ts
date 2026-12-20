/** Manager protocol only. Synthetic bytes here never count as a successful guest invocation. */
import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openProviders } from './providers.js';
import { hash } from './projection.js';

async function store() {
  const scratch=await mkdtemp(join(tmpdir(),'layout-'));
  const start=()=>openProviders({scratch,runner:'unavailable',expected:{cargo:'',manifest:'',runner:'',planner:''}});
  const first=start();
  const db=new Database(join(scratch,'layout.sqlite'));
  function seed(head:number,gain:number,worldDigest='test-world') {
    const bytes=JSON.stringify({gain,worldDigest,imports:[]});
    const release=hash(bytes);
    db.run('INSERT OR IGNORE INTO releases VALUES(?,?)',[release,bytes]);
    const params={base:head,release,preview:150+gain*10,rollback:false,elapsed:5};
    db.run('INSERT OR REPLACE INTO staging VALUES(?,?)',['history',JSON.stringify(params)]);
    return {action:'activate',panel:'history',head,release,preview:params.preview} as const;
  }
  return {first,start,db,seed};
}

test('restart on either side of commit, journal CAS and rollback issue fresh generations',async()=>{
  const {first,start,db,seed}=await store();
  const one=seed(0,1);
  await first.close();
  const next=start();
  expect(await next(one)).toMatchObject({generation:1,head:1,release:one.release});
  const proposed=seed(1,2);
  await expect(next({...proposed,preview:0})).rejects.toThrow('E_APPROVAL');
  await expect(next({...proposed,release:one.release})).rejects.toThrow('E_APPROVAL');
  expect(await next(proposed)).toMatchObject({generation:2,head:2,previous:one.release});
  await next.close();
  const reopened=start();
  await expect(reopened(proposed)).rejects.toThrow('E_STALE_LAYOUT');
  await expect(reopened({action:'adjust',panel:'history',head:2,delta:10,result:160})).rejects.toThrow('E_PROPOSAL');
  await reopened({action:'adjust',panel:'history',head:2,delta:10,result:170});
  await reopened({action:'rollback',panel:'history',head:3});
  expect(await reopened({...one,head:3,preview:180})).toMatchObject({generation:3,head:4,px:170,release:one.release});
  expect(await reopened({panel:'source',action:'inspect'})).toMatchObject({state:{generation:0,px:360}});
  await reopened.close();db.close();
});

test('bad world, changed bytes, interrupted switch, revocation and stale handle cannot commit',async()=>{
  const {first,db,seed}=await store();
  const one=seed(0,1);
  await first(one);
  await expect(first(seed(1,2,'other-world'))).rejects.toThrow('E_MIGRATION');
  const proposal=seed(1,2);
  db.exec("CREATE TRIGGER deny BEFORE DELETE ON staging BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  await expect(first(proposal)).rejects.toThrow('interrupted');
  expect(await first({panel:'history',action:'inspect'})).toMatchObject({state:{release:one.release,head:1},draft:{release:proposal.release}});
  db.exec('DROP TRIGGER deny');
  db.run('UPDATE releases SET artifact=? WHERE id=?',['{}',proposal.release]);
  await expect(first(proposal)).rejects.toThrow('E_RELEASE_PIN');
  await first({panel:'history',head:1,action:'revoke'});
  await expect(first(proposal)).rejects.toThrow('E_STALE_LAYOUT');
  await expect(first({...proposal,head:2})).rejects.toThrow('E_REVOKED');
  await expect(first({panel:'history',action:'download',release:one.release})).rejects.toThrow('E_DENIED');
  await first({panel:'history',head:2,action:'restore'});
  await expect(first({...proposal,head:3})).rejects.toThrow('E_APPROVAL');
  await first.close();db.close();
});
