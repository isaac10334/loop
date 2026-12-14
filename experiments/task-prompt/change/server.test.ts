import {test, expect} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

test('real clean server: disposable fixture approvals, stale gates and revoke', async () => {
  const root=await mkdtemp(join(tmpdir(),'loop-clean-'));
  const listener=Bun.listen({hostname:'127.0.0.1',port:0,socket:{data(){}}}); const port=listener.port; listener.stop();
  const origin=`http://127.0.0.1:${port}`;
  const server=Bun.spawn([process.execPath,resolve('experiments/task-prompt/server.ts'),process.execPath,root,String(port),'--clean'],{stdout:'ignore',stderr:'ignore'});
  try {
    let page:Response|undefined;
    for(let i=0;i<100;i++) { try { page=await fetch(origin); break; } catch { await Bun.sleep(30); } }
    expect(page).toBeDefined();
    const html=await page!.text(); const config=JSON.parse(html.match(/<meta name="loop" content="([^"]+)"/)![1]!.replaceAll('&quot;','"').replaceAll('&amp;','&'));
    expect(config.clean).toBe(true);
    const post=(path:string,body:unknown)=>fetch(origin+path,{method:'POST',headers:{origin,'content-type':'application/json','x-loop-view':config.view},body:JSON.stringify(body)});
    for(const route of ['/list','/plan','/run']) expect((await post(route,{})).status).toBe(403);
    let state=await (await post('/change/start',{variant:'greeting'})).json();
    const old=state.gate; expect(state.stage).toBe('read');
    state=await (await post('/change/approve',{gate:state.gate})).json();
    expect(state.before).toContain('"greeting":"hello"'); expect((await post('/change/approve',{gate:old})).status).toBe(409);
    state=await (await post('/change/approve',{gate:state.gate})).json();
    expect(state.candidate.diff).toContain('hello, world');
    state=await (await post('/change/approve',{gate:state.gate})).json(); expect(state.result.ok).toBe(true);
    state=await (await post('/change/approve',{gate:state.gate})).json(); expect(state.disposition).toBe('committed'); expect(state.generation).toBe(1);
    expect(JSON.parse(state.candidate.after).punctuation).toBe('!');
    state=await (await post('/change/start',{variant:'whole'})).json();
    await post('/change/stop',{}); expect((await post('/change/approve',{gate:state.gate})).status).toBe(409);
  } finally { server.kill(); await server.exited; await rm(root,{recursive:true,force:true}); }
},20000);
