/** Trusted loopback bridge for one operator-selected project. No URL or
 * credentials in the page, child process environment, session file or receipts. */
import { join } from 'node:path';
import { prepareTranslation } from '../workbench-guests/build.js';
import type { Build, CloudCommand } from '../cloud-compiler/contract.js';

export interface CompilerAccess { origin:string; token:string; project:string }
const digest=(bytes:string|Uint8Array)=>Bun.SHA256.hash(bytes,'hex');
const invalid=()=>Error('Compiler returned an inconsistent receipt');
const route='/api/v1/compilations';
const validId=(id:string)=>typeof id==='string' && /^[0-9a-f]{32}$/.test(id);

export function connectCompiler({ origin, token, project }:CompilerAccess) {
  if (typeof origin!=='string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || new URL(origin).origin!==origin ||
      typeof token!=='string' || !/^[A-Za-z0-9_.-]{24,512}$/.test(token) || typeof project!=='string' || !/^[a-z0-9-]{1,64}$/.test(project)) {
    throw Error('Expected a trusted loopback compiler and scoped project token');
  }
  async function request(path:string,body?:object) {
    let response:Response;
    try {
      response=await fetch(origin+route+path,{method:body?'POST':'GET',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},
        body:body?JSON.stringify(body):undefined,redirect:'error',proxy:'',credentials:'omit',verbose:false,signal:AbortSignal.timeout(5000)});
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
  async function read(id:string,after=0) {
    if (!validId(id) || !Number.isSafeInteger(after) || after<0) throw invalid();
    return check(await (await request(`/${id}?after=${after}`)).json(),id);
  }
  return async function command(input:CloudCommand) {
    switch(input.action) {
      case 'starter':return (await Bun.file(join(import.meta.dir,'../../crates/loop-cloud/tests/echo.wat')).text()).replaceAll('\r\n','\n');
      case 'list':{
        const rows:Build[]=await (await request(`?project=${project}`)).json();
        return rows.map(row=>check(row));
      }
      case 'read':return read(input.id,input.after);
      case 'submit':{
        const {source,key}=input;
        if(typeof source!=='string'||Buffer.byteLength(source)>65536||/[\0\ud800-\udfff]/u.test(source)||typeof key!=='string') throw Error('Expected up to 64 KiB of UTF-8 WAT');
        const row=check(await (await request('',{project,source,key})).json());
        if(row.source_sha256!==digest(source)) throw invalid();
        return row;
      }
      case 'cancel':
        await read(input.id);
        return check(await (await request(`/${input.id}/cancel`,{})).json(),input.id);
      case 'open':{
        const job=await read(input.id);
        if(job.status!=='succeeded'||!job.digest||job.digest!==input.digest) throw invalid();
        const bytes=await (await request(`/${input.id}/output`)).bytes();
        if(bytes.length>131072 || digest(bytes)!==job.digest) throw invalid();
        const artifact=await prepareTranslation(bytes);
        if(artifact.sha256!==job.digest || artifact.plan.imports.length) throw invalid();
        return artifact;
      }
      default:throw Error('Unknown compiler operation');
    }
  };
}
