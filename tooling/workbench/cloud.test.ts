import { expect, test } from 'bun:test';
import { connectCompiler } from './cloud.js';
import { guestSource } from '../workbench-guests/build.js';
import { layoutPins } from '../cloud-compiler/layout-build.js';

// Abort while the authorized metadata read is parked. Revocation must stop
// not just adoption, but the next bearer read as well.
test('paired revoke during metadata cannot start a download',async()=>{
  const source=await guestSource('rust',1);
  const pin=layoutPins.find(p=>p.language==='rust' && p.gain===1)!;
  const id='e'.repeat(32);
  const held=Promise.withResolvers<void>(),reached=Promise.withResolvers<void>();
  let downloads=0;
  const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
    if(request.url.endsWith('/output')){downloads++;return new Response(null,{status:403});}
    reached.resolve();await held.promise;
    return Response.json({id,project:'default',status:'succeeded',source_sha256:pin.sourceSha256,digest:pin.sha256,pins:{profile:'layout-v1'}});
  }});
  try {
    const bridge=connectCompiler({origin:server.url.origin,token:'a'.repeat(40),project:'default',paired:true});
    const control=new AbortController();
    const task=bridge.layout(source,{id,digest:pin.sha256},control.signal).catch(()=>null);
    await reached.promise;control.abort();held.resolve();
    expect(await task).toBeNull();expect(downloads).toBe(0);
  } finally {held.resolve();await server.stop(true);}
});
