/** Trusted loopback bridge for one operator-selected project. No URL or
 * credentials in the page, child process environment, session file or receipts. */
import { join } from 'node:path';
import { prepareTranslation, type GuestArtifact } from '../workbench-guests/build.js';
import { identifyLayout } from '../cloud-compiler/layout-build.js';
import type { Build, CloudCommand } from '../cloud-compiler/contract.js';

export interface CompilerAccess { origin:string; token:string; project:string; paired?:boolean }
const digest=(bytes:string|Uint8Array)=>Bun.SHA256.hash(bytes,'hex');
const invalid=()=>Error('Compiler returned an inconsistent receipt');
const route='/api/v1/compilations';
const validId=(id:string)=>typeof id==='string' && /^[0-9a-f]{32}$/.test(id);

export function connectCompiler({ origin, token, project, paired }:CompilerAccess) {
  if (typeof origin!=='string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || new URL(origin).origin!==origin ||
      typeof token!=='string' || !/^[A-Za-z0-9_.-]{24,512}$/.test(token) || typeof project!=='string' || !/^[a-z0-9-]{1,64}$/.test(project)) {
    throw Error('Expected a trusted loopback compiler and scoped project token');
  }
  async function request(path:string,body?:object,signal?:AbortSignal) {
    signal?.throwIfAborted();
    const timeout=AbortSignal.timeout(5000);
    let response:Response;
    try {
      response=await fetch(origin+route+path,{method:body?'POST':'GET',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},
        body:body?JSON.stringify(body):undefined,redirect:'error',proxy:'',credentials:'omit',verbose:false,signal:signal ? AbortSignal.any([signal,timeout]) : timeout});
    } catch {throw Error('Compiler service unavailable');}
    if(!response.ok){
      await response.body?.cancel();
      throw Error(`Compiler request refused (${response.status})`);
    }
    return response;
  }
  function check(row:Build,id?:string) {
    if (!validId(row?.id) || row.project!==project || (id!==undefined && row.id!==id) || !/^[0-9a-f]{64}$/.test(row.source_sha256)) throw invalid();
    return row;
  }
  async function read(id:string,after=0,signal?:AbortSignal) {
    if (!validId(id) || !Number.isSafeInteger(after) || after<0) throw invalid();
    return check(await (await request(`/${id}?after=${after}`,undefined,signal)).json(),id);
  }
  async function fetchArtifact(job:Build,pin:string,limit:number,signal?:AbortSignal){
    if(job.status!=='succeeded'||!pin||job.digest!==pin) throw invalid();
    const bytes=await (await request(`/${job.id}/output`,undefined,signal)).bytes();
    signal?.throwIfAborted();
    if(bytes.length>limit || digest(bytes)!==pin) throw invalid();
    const artifact=await prepareTranslation(bytes);
    signal?.throwIfAborted();
    if(artifact.sha256!==pin || artifact.plan.imports.length) throw invalid();
    return artifact;
  }
  async function layout(source:string,receipt:{id:string;digest:string},signal:AbortSignal):Promise<GuestArtifact> {
    const pin=identifyLayout(source);
    if(paired!==true || !pin || pin.sha256!==receipt.digest) throw invalid();
    const job=await read(receipt.id,0,signal);
    if(!('profile' in job.pins) || job.pins.profile!=='layout-v1' || job.source_sha256!==pin.sourceSha256) throw invalid();
    return {...pin,source,imports:[],...await fetchArtifact(job,pin.sha256,192*1024,signal)};
  }
  async function command(input:CloudCommand,signal?:AbortSignal) {
    switch(input.action) {
      case 'starter':return (await Bun.file(join(import.meta.dir,'../../crates/loop-cloud/tests/echo.wat')).text()).replaceAll('\r\n','\n');
      case 'list':{
        const rows:Build[]=await (await request(`?project=${project}`)).json();
        return rows.map(row=>check(row));
      }
      case 'read':return read(input.id,input.after);
      case 'layout':
      case 'submit':{
        const {source,key}=input;
        const profile=input.action==='layout'?'layout-v1':'wat';
        if(profile==='layout-v1' && (paired!==true || !identifyLayout(source))) throw invalid();
        if(typeof source!=='string'||Buffer.byteLength(source)>65536||/[\0\ud800-\udfff]/u.test(source)||typeof key!=='string') throw Error('Expected up to 64 KiB of UTF-8 WAT');
        const row=check(await (await request('',{project,source,key,profile})).json());
        if(row.source_sha256!==digest(source)) throw invalid();
        return row;
      }
      case 'cancel':
        await read(input.id);
        return check(await (await request(`/${input.id}/cancel`,{})).json(),input.id);
      case 'open':{
        const job=await read(input.id,0,signal);
        if('profile' in job.pins) throw invalid();
        return fetchArtifact(job,input.digest,128*1024,signal);
      }
      default:throw Error('Unknown compiler operation');
    }
  }
  return Object.assign(command,{layout});
}
