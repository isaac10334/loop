import {test, expect} from 'bun:test';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

test('real CLI discovery, custom read binding and one-use pinned approval', async () => {
  const root=await mkdtemp(join(tmpdir(),'loop task '));
  const binary=resolve(process.env.LOOP_TEST_BINARY??`target/debug/loop${process.platform==='win32'?'.exe':''}`);
  const state=await mkdtemp(join(tmpdir(),'loop runs '));
  const listener=Bun.listen({hostname:'127.0.0.1',port:0,socket:{data(){}}});
  const port=listener.port; listener.stop();
  const origin=`http://127.0.0.1:${port}`;
  const server=Bun.spawn([process.execPath,resolve('experiments/task-prompt/server.ts'),binary,root,String(port)],{stdout:'pipe',stderr:'pipe',env:{...process.env,LOOP_PROMPT_RUN_DIR:state}});
  try {
    await writeFile(join(root,'loop.tasks.json'),JSON.stringify({version:1,tasks:[{id:'explain',provider:'local:manifest@1'}]}));
    let page:Response|undefined;
    for(let i=0;i<100;i++) { try { page=await fetch(origin); break; } catch { await Bun.sleep(30); } }
    expect(page).toBeDefined();
    const html=await page!.text();
    const raw=html.match(/<meta name="loop" content="([^"]+)"/)! [1]!;
    const config=JSON.parse(raw.replaceAll('&quot;','"').replaceAll('&amp;','&'));
    const post=(path:string,body:unknown,headers:Record<string,string>={})=>fetch(origin+path,{method:'POST',headers:{origin,'content-type':'application/json','x-loop-view':config.view,...headers},body:JSON.stringify(body)});
    expect((await post('/list',{}, {origin:'http://evil.invalid'})).status).toBe(403);
    const cli = async (...args:string[]) => {
      const child = Bun.spawn([binary,...args],{cwd:root,stdout:'pipe',stderr:'pipe'});
      const output = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      return output;
    };
    await cli('create','sample','--template','component','--language','rust','--yes');
    await writeFile(join(root,'loop.toml'),await Bun.file(join(root,'sample','loop.toml')).text());
    const catalog=await (await post('/list',{})).json();
    expect(catalog.tasks.find((x:any)=>x.id==='explain').provenance).toBe('loop.tasks.json');
    expect(catalog).toEqual(JSON.parse(await cli('task','list','--json')));
    for (const id of ['dev','build','run']) {
      expect(catalog.tasks.some((task:any)=>task.id===id)).toBe(true);
      expect((await post('/plan',{id})).status).toBe(409);
    }
    for(const id of ['--root','../inspect','missing']) expect((await post('/plan',{id})).status).toBe(409);
    const response=await post('/plan',{id:'explain'}); expect(response.status).toBe(200);
    const proposal=await response.json(); expect(proposal.plan.id).toBe('explain');
    expect((await post('/run',{...proposal,digest:'0'.repeat(64)})).status).toBe(409);
    const {schemaVersion,plan,digest}=proposal;
    expect({schemaVersion,plan,digest}).toEqual(JSON.parse(await cli('task','plan','explain','--json')));
    const receipt=await post('/run',proposal); expect(receipt.status).toBe(200);
    const result=await receipt.json();
    expect(result.plan).toEqual(proposal.plan);
    expect(result.runId).toHaveLength(36);
    expect(await (await post('/receipt',{run:result.runId})).json()).toEqual({run:result.runId,state:'complete',epoch:1,digest:proposal.digest});
    expect((await post('/receipt',{run:'../escape'})).status).toBe(409);
    expect((await post('/receipt',{run:result.runId},{'x-loop-view':'other'})).status).toBe(403);
    expect((await post('/run',proposal)).status).toBe(409);
    const stale=await (await post('/plan',{id:'explain'})).json();
    await writeFile(join(root,'loop.tasks.json'),JSON.stringify({version:1,tasks:[{id:'explain',provider:'local:manifest@1'}]})+'\n');
    expect((await post('/run',stale)).status).toBe(409);
    expect((await post('/run',stale)).status).toBe(409);
    await rm(join(root,'loop.toml'));
    await writeFile(join(root,'loop.config.ts'),"throw new Error('must not execute')");
    const catalog2=await (await post('/list',{})).json();
    expect(catalog2.tasks.find((x:any)=>x.id==='dev').provider).toBe('local:host-kit@1');
    expect((await post('/plan',{id:'dev'})).status).toBe(409);
  } finally { server.kill(); await server.exited; await rm(root,{recursive:true,force:true}); await rm(state,{recursive:true,force:true}); }
}, 20000);
