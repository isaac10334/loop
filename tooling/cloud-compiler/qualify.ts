/** Explicit destructive rehearsal. Exclusive use of a newly provisioned local
 * namespace only. Operator launches no other supervisors. Never log a lease. */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Build, Lease } from './contract.js';
import { compileWat, workerPins } from './compiler.js';

const jobs='/api/v1/compilations';
const workers='/api/v1/compiler/';
const sha=(bytes:Uint8Array)=>Bun.SHA256.hash(bytes,'hex');
const tools={wasmtime:process.env.LOOP_WAT_WASMTIME!,driver:process.env.LOOP_WAT_DRIVER!,parser:process.env.LOOP_WAT_PARSER!};
type Access={origin:string;operator:string;alpha:string;bravo:string;disposable:boolean};

async function qualify({origin,operator,alpha,bravo,disposable}:Access) {
  if (!disposable || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || !operator || !alpha || !bravo || alpha===bravo) throw Error('access');
  const source=(await Bun.file(join(import.meta.dir,'../../crates/loop-cloud/tests/echo.wat')).text()).replaceAll('\r\n','\n');
  const pins=await workerPins(tools);
  async function api(route:string,status:number,bearer?:string,body?:object,method=body?'POST':'GET',admin=false) {
    const headers=new Headers({'Content-Type':'application/json'});
    if(bearer) headers.set('Authorization',`Bearer ${bearer}`);
    if(admin) headers.set('X-Loop-Admin-Token',operator);
    const res=await fetch(origin+route,{headers,method,body:JSON.stringify(body),signal:AbortSignal.timeout(10000),redirect:'error',proxy:'',verbose:false});
    if(res.status!==status) throw Error(`Unexpected ${res.status} for ${method} ${route} (expected ${status})`);
    if(status===204||status>=400) { await res.body?.cancel(); return; }
    return res.headers.get('content-type')?.startsWith('application/json') ? res.json() : res.bytes();
  }
  async function org(){
    const slug='rehearsal-'+crypto.randomUUID().slice(0,12);
    return (await api('/api/v1/orgs',201,undefined,{slug,display_name:slug},'POST',true)).token as string;
  }
  assert.equal((await api('/healthz',200)).compiler,true);
  const owner=await org(),foreign=await org();
  const grant=(...scopes:string[])=>api('/api/v1/tokens',201,owner,{label:'trial',scopes});
  const writer=await grant('build'),reader=await grant('read');
  const job=(key:string,text=source)=>({project:'default',key,source:text});
  const submit=(key:string,token=owner,text=source):Promise<Build>=>api(jobs,200,token,job(key,text));
  const read=(id:string):Promise<Build & {units?:number}>=>api(`${jobs}/${id}`,200,reader.token);
  const cancel=(id:string)=>api(`${jobs}/${id}/cancel`,200,owner,{});
  const login={worker:'alpha',pins};
  const claim=():Promise<Lease>=>api(workers+'claim',200,alpha,login);
  const collect=()=>api(workers+'collect',200,undefined,{},'POST',true);
  const result=async(text:string)=>{
    const parsed=await compileWat(text,tools,AbortSignal.timeout(20000));
    if(!('bytes' in parsed)) throw Error('fixture dependency');
    return {digest:sha(parsed.bytes),bytes_base64:Buffer.from(parsed.bytes).toString('base64')};
  };
  const output=await result(source);
  async function park(key:string,token=owner,text=source) {
    const row=await submit(key,token,text);
    const {id,generation,proof}=await claim();
    assert.equal(id,row.id);
    const ref={worker:'alpha',id,generation,proof};
    const blob=text===source?output:await result(text);
    const completion={...ref,digest:blob.digest};
    await api(workers+'claim',204,alpha,login);
    await api(workers+'commit',409,alpha,completion);
    await api(workers+'upload',400,alpha,{...ref,...blob,digest:'wrong'});
    await api(workers+'upload',204,alpha,{...ref,...blob});
    await api(workers+'upload',409,alpha,{...ref,...blob});
    await api(workers+'renew',401,bravo,ref);
    await api(workers+'renew',409,bravo,{...ref,worker:'bravo'});
    await api(workers+'fail',409,alpha,{...ref,error:{code:'malformed'}});
    await api(jobs+'/'+id+'/output',404,owner);
    return completion;
  }
  await api(jobs,403,reader.token,job('read-only'));
  await api(jobs,400,owner,job('oversize','é'.repeat(32769)));
  const revoked=await park('revoked',writer.token);
  await api(jobs+'/'+revoked.id,403,writer.token);
  await api('/api/v1/tokens/'+writer.token_id,200,owner,undefined,'DELETE');
  await api(workers+'commit',409,alpha,revoked);
  assert.equal((await collect()).swept,1); // even with no live supervisor
  const denied=await read(revoked.id);
  assert.equal(denied.error?.code,'revoked');assert.equal(denied.units,0);
  const cancelled=await park('cancel');
  await api(`${jobs}/${cancelled.id}/cancel`,403,reader.token,{});
  await api(`${jobs}/${cancelled.id}/cancel`,404,foreign,{});
  await cancel(cancelled.id);await cancel(cancelled.id);
  await api(workers+'commit',409,alpha,cancelled);
  assert.equal((await read(cancelled.id)).units,0);
  const invalid=await park('bad-abi',owner,'(component)');
  await api(workers+'commit',204,alpha,invalid);
  const rejected=await read(invalid.id);
  assert.equal(rejected.error?.code,'invalid-component');assert.equal(rejected.generation,1);assert.equal(rejected.units,0);
  const lost=await park('expired');
  // Cross the service deadline without making any intervening claims.
  await Bun.sleep(9250);
  await api(workers+'commit',409,alpha,lost);
  assert.equal((await read(lost.id)).status,'queued');
  await cancel(lost.id);
  const final=await park('commit');
  const {id,digest}=final;
  // Discard acknowledgement; resolve by the original operation and receipt.
  await api(workers+'commit',204,alpha,final);
  await api(workers+'commit',409,alpha,final);
  await api(`${jobs}/${id}/cancel`,409,owner,{});
  const again=await submit('commit'); assert.equal(again.id,id);
  await api(jobs,409,owner,job('commit','(component)'));
  await api(`${jobs}/${id}?after=5000`,400,owner);
  await api(`${jobs}/${id}/output`,404,foreign);
  assert.equal((await collect()).swept,4); assert.equal((await collect()).swept,4);
  assert.equal(sha(await api(`${jobs}/${id}/output`,200,reader.token)),digest);
  const win=await read(id);assert.equal(win.units,1);assert.equal(win.settled,1);
  assert.equal(win.events.filter(e=>e.kind==='succeeded').length,1);
  const held=await Promise.all(['one','two','three'].map(key=>submit(key)));
  await api(jobs,409,owner,job('overdraft'));
  const peer=await submit('commit',foreign);
  assert.equal((await claim()).id,peer.id); // tenants without previous service take priority
  await api(`${jobs}/${peer.id}/cancel`,200,foreign,{});
  for(const row of held)await cancel(row.id);
  await api(workers+'claim',204,alpha,login);
  return {id,digest,revoked:denied.status,cancelled:cancelled.id,rejected:rejected.error,expired:lost.id,settled:win.settled,units:win.units,retired:4};
}
if(import.meta.main){
  try {console.log(JSON.stringify(await qualify(await Bun.stdin.json())));}
  catch(e){
    // Assertion diffs can include sensitive DTOs. Emit only source locations.
    console.error('Compiler qualification failed',e instanceof Error?e.stack?.match(/qualify\.ts:\d+:\d+/g):'');process.exitCode=1;
  }
}
