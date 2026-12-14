import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {Journal} from './journal';
import {serveRun} from './service';

const root=resolve(import.meta.dir,'../../..');
const cli=process.env.LOOP_TEST_BINARY??join(root,'target','debug',process.platform==='win32'?'loop.exe':'loop');
function inspect(verb:string,...extra:string[]){
  const r=Bun.spawnSync([cli,'task',verb,'inspect','--root',root,'--json',...extra]);
  if(r.exitCode!==0) throw Error(r.stderr.toString());
  return JSON.parse(r.stdout.toString());
}
function post(url:string,token:string,action='view', request='finish'){
  return fetch(url,{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify({action,request}),signal:AbortSignal.timeout(2000)});
}
async function watching(s:ReturnType<typeof serveRun>){
  const start=performance.now();
  while(!s.watchers && performance.now()-start<500)await Bun.sleep(5);
  expect(s.watchers).toBe(1);
}

test('reconnect by run ID after journal reopen; watch, revoke, dedupe, stop and expire',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'loop-watch-')), file=join(dir,'proof.sqlite');
  let j=new Journal(file);
  const plan=inspect('plan'), c=j.create(plan);
  let s=serveRun(j,c.run,15_000);
  try {
    expect((await post(s.url,'0'.repeat(64))).status).toBe(403);
    expect((await post(s.url.replace(c.run,crypto.randomUUID()),c.view)).status).toBe(403);
    const first=await (await post(s.url,c.view)).json();
    expect(first).toMatchObject({present:true,state:'ready',run:c.run});
    expect(first.plan).toBeUndefined();
    const lease=j.lease(c.run,c.execute,10000);
    j.dispatch(lease,c.execute);
    j.output(lease,c.execute,inspect('run','--expect',plan.digest));
    await s.stop(); j.close();
    j=new Journal(file); s=serveRun(j,c.run,15000);
    expect((await post(s.url,c.view,'promote')).status).toBe(403);
    expect(j.view(c.run,c.view).state).toBe('output');
    const watch=post(s.url,c.view,'watch'); await watching(s);
    const result=await (await post(s.url,c.execute,'promote')).json();
    expect(result).toMatchObject({state:'complete',digest:plan.digest});
    expect(await (await watch).json()).toEqual(result);
    expect(await (await post(s.url,c.execute,'promote')).json()).toEqual(result);
    expect((await post(s.url,c.execute,'promote','other')).status).toBe(403);
    const revoked=post(s.url,c.view,'watch'); await watching(s);
    j.revoke(c.run,c.execute,c.view);
    expect((await revoked).status).toBe(403);
    const stopped=post(s.url,c.execute,'watch').catch(()=>null); await watching(s);
    await s.stop(); await stopped;
    expect(s.watchers).toBe(0);
    s=serveRun(j,c.run,50); await Bun.sleep(90);
    expect(s.active).toBe(false);
    await expect(post(s.url,c.execute)).rejects.toThrow();
    expect(j.view(c.run,c.execute).result.digest).toBe(plan.digest);
  }finally{await s.stop();j.close();rmSync(dir,{recursive:true,force:true});}
});
