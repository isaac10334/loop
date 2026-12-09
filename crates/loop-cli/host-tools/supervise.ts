/** One process/session owns one launch and callback map. Artifacts never import executable config. */
import {mkdir,writeFile,readFile,unlink,copyFile} from 'node:fs/promises';
import {resolve,relative} from 'node:path';
import {createResourceOwner,canonicalHostJson,type PluginContext} from '@loop-kit/host';
import {assertCurrent,sha,error,localFile,type Evaluation} from './evaluate';
import {writePinnedBrowserAssets} from './browser-assets';
import {startNativeRuntime,NativeStartupCleanupError} from './native';
import {browserDevelopment} from './development';
import {createLaunchRecordPublisher} from './launch-record';
import {acquireReservation} from './reservation';
import {describeFailure,failureCode,guardRejection} from './diagnostic';
import browserLiveSource from './browser-live.ts' with {type:'text'};
import nativeRuntimeSource from './dist/native-runtime.js' with {type:'text'};
export interface Running {endpoint?:string;stop():Promise<void>;inspect():unknown}
function moduleSource(ev:Evaluation){const refs=[ev.plan.coordinator,ev.plan.application,...ev.plan.plugins.flatMap(p=>p.contributions.map(c=>c.entry))];const unique=[...new Set(refs.map(m=>m.specifier))];return {imports:unique.map((spec,i)=>`import * as m${i} from ${JSON.stringify(spec.startsWith('.')?resolve(ev.root,spec):Bun.resolveSync(spec,ev.root))};`).join('\n'),map:`{${unique.map((s,i)=>`${JSON.stringify(s)}:m${i}`).join(',')}}`};}
async function bundle(root:string,source:string,output:string,name:string,target:'bun'|'browser'){
 const result=await Bun.build({entrypoints:['loop:entry'],target,format:'esm',minify:true,outdir:output,naming:name,plugins:[{name:'loop-generated-entry',setup(b){b.onResolve({filter:/^loop:(entry|native-runtime)$/},args=>({path:args.path,namespace:'loop'}));b.onLoad({filter:/.*/,namespace:'loop'},args=>({contents:args.path==='loop:native-runtime'?nativeRuntimeSource:source,loader:'ts',resolveDir:root}));}}]});if(!result.success)error('E_BUILD',result.logs.map(String).join('\n'));
}
export async function buildBrowser(ev:Evaluation,output:string,live=false):Promise<{path:string;digest:string}>{
 await assertCurrent(ev);if(!live&&ev.plan.plugins.some(p=>p.hooks.length))error('E_NONPORTABLE_CALLBACK','Static browser build cannot drop coordinator hooks; move work to runtime module exports');await mkdir(output,{recursive:true});const modules=moduleSource(ev);
 const runtimePlan={...ev.plan,provenance:live?ev.plan.provenance:{executedConfig:true,artifact:true}};const coordinator=ev.plan.coordinator;const coordinatorPath=coordinator.specifier.startsWith('.')?resolve(ev.root,coordinator.specifier):Bun.resolveSync(coordinator.specifier,ev.root);
 const source=live
  ? `import * as coordinator from ${JSON.stringify(coordinatorPath)};
const bootstrapBrowser=coordinator[${JSON.stringify(coordinator.export)}];\n${modules.imports}
export async function activate(signal){return await bootstrapBrowser({plan:${JSON.stringify(runtimePlan)},modules:${modules.map},root:document.querySelector('#app'),workerUrl:'./component-worker.js',signal});}`
  : `import * as coordinator from ${JSON.stringify(coordinatorPath)};
const bootstrapBrowser=coordinator[${JSON.stringify(coordinator.export)}];\n${modules.imports}
let __runtime,__controller,__generation=0,__queue=Promise.resolve();
const __run=(fn)=>{const next=__queue.then(fn,fn);__queue=next.then(()=>{},()=>{});return next;};
const __stop=async(reason)=>{const rt=__runtime,ctrl=__controller;__runtime=undefined;__controller=undefined;ctrl?.abort(reason);if(rt)await rt.dispose(reason);};
const __start=async()=>{const ctrl=new AbortController();__controller=ctrl;try{const rt=await bootstrapBrowser({plan:${JSON.stringify(runtimePlan)},modules:${modules.map},root:document.querySelector('#app'),workerUrl:'./component-worker.js',signal:ctrl.signal});__runtime=rt;__generation++;return rt;}catch(e){if(__controller===ctrl)__controller=undefined;throw e;}};
export const dispose=(reason)=>__run(()=>__stop(reason));
export const restart=(reason)=>__run(async()=>{await __stop(reason);return await __start();});
export const getGeneration=()=>__generation;
globalThis.__loopLifecycle={restart,dispose,getGeneration};
await __run(()=>__start());
window.addEventListener('pagehide',()=>{void dispose('pagehide');});`;
await bundle(ev.root,source,output,'app.js','browser');
 const liveScript=live?new Bun.Transpiler({loader:'ts'}).transformSync(browserLiveSource)+`\nrunBrowserLive(()=>import('./app.js?incarnation='+crypto.randomUUID()));`:'';
  if(ev.plan.profile.id.includes('components'))await bundle(ev.root,`import {installPolyengineWorker} from ${JSON.stringify(Bun.resolveSync('@loop-kit/component-polyengine',ev.root))};installPolyengineWorker();`,output,'component-worker.js','browser');
 await writeFile(resolve(output,'index.html'),'<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="icon" href="data:,"><title>Loop</title></head><body><main id="app"></main>'+(live?'<script type="module">'+liveScript+'</script>':'<script type="module" src="./app.js"></script>')+'</body></html>');await writePinnedBrowserAssets(ev.browserAssets,ev.root,output,localFile,async file=>new Uint8Array(await readFile(file)),async (file,bytes)=>{await writeFile(file,bytes);},sha);await assertCurrent(ev);return {path:output,digest:sha(await readFile(resolve(output,'app.js')))};
}
/** Standalone native Bun runner plus pinned plan/modules; invokes the installed CLI, never a checkout binary. */
export async function buildNative(ev:Evaluation,output:string):Promise<{path:string;digest:string}>{
 await assertCurrent(ev);if(ev.plan.plugins.some(p=>p.hooks.length))error('E_NONPORTABLE_CALLBACK','Standalone build cannot serialize coordinator hooks; move runtime work to module exports');await mkdir(output,{recursive:true});const modules=moduleSource(ev);let plan={...ev.plan,provenance:{executedConfig:true,artifact:true}};const backendName=process.platform==='win32'?'loop.exe':'loop';const backend=process.env.LOOP_CLI_EXECUTABLE;if(!backend)error('E_NATIVE_BACKEND','Native build requires the selected installed CLI executable');await copyFile(backend,resolve(output,backendName));const backendDigest=sha(await readFile(resolve(output,backendName)));
 if(plan.profile.id==='loop:profile/native-components'){const options=plan.kitOptions as any;const bytes=await readFile(resolve(ev.root,options.component.path));if(sha(bytes)!==options.component.sha256)error('E_STALE_INPUT','Component changed');await writeFile(resolve(output,'application.wasm'),bytes);plan={...plan,kitOptions:{...options,component:{path:'./application.wasm',sha256:options.component.sha256}}};const {planId:_,provenance:__,...projection}=plan;plan={...plan,planId:sha(canonicalHostJson(projection))};}
 const source=`import {startNativeRuntime} from 'loop:native-runtime';\n${modules.imports}\nconst backendBytes=await Bun.file(import.meta.dir+'/'+${JSON.stringify(backendName)}).bytes();if(new Bun.CryptoHasher('sha256').update(backendBytes).digest('hex')!==${JSON.stringify(backendDigest)})throw new Error('E_STALE_ARTIFACT: native backend digest mismatch');const controller=new AbortController();const runtime=await startNativeRuntime({plan:${JSON.stringify(plan)},modules:${modules.map},root:import.meta.dir,backend:import.meta.dir+'/'+${JSON.stringify(backendName)},profileDir:import.meta.dir+'/.loop-profile/'+crypto.randomUUID(),instanceId:crypto.randomUUID(),epoch:crypto.randomUUID(),signal:controller.signal,onClosed:()=>controller.abort()});process.on('SIGINT',()=>controller.abort());process.on('SIGTERM',()=>controller.abort());controller.signal.addEventListener('abort',()=>void runtime.dispose());`;
 await bundle(ev.root,source,output,'run.js','bun');await writeFile(resolve(output,'README.txt'),'Run with Bun 1.3.14: bun --no-install --no-env-file run.js\nThe exact native backend is bundled beside this runner; no checkout or installed CLI is needed.\nThis trusted host runner grants no guest imports by itself.\n');await writeFile(resolve(output,'artifacts.json'),JSON.stringify({schemaVersion:1,files:[{path:backendName,sha256:backendDigest},{path:'run.js',sha256:sha(await readFile(resolve(output,'run.js')))}]}));await assertCurrent(ev);return {path:output,digest:sha(await readFile(resolve(output,'run.js')))};
}
export async function launch(ev:Evaluation,request:any):Promise<Running>{
 await assertCurrent(ev);const instance=request.instance??crypto.randomUUID();if(!/^[a-z0-9][a-z0-9.-]{0,63}$/.test(instance)||['.','..'].includes(instance))error('E_INSTANCE','Invalid portable lowercase instance id');const epoch=request.epoch??crypto.randomUUID();if(typeof epoch!=='string'||!/^[a-z0-9][a-z0-9-]{0,127}$/.test(epoch)||/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(epoch))error('E_EPOCH','Invalid portable lowercase epoch');const instanceDirectory=resolve(ev.root,'.loop','instances',ev.plan.targetId,instance);const path=resolve(instanceDirectory,epoch);await mkdir(instanceDirectory,{recursive:true});try{await mkdir(path);}catch(e){if((e as NodeJS.ErrnoException).code==='EEXIST')error('E_EPOCH_REUSED','Launch epoch already exists');throw e;}const controller=new AbortController();const owners=new Map<string,ReturnType<typeof createResourceOwner>>();let runtime:{dispose():Promise<void>}|undefined,server:ReturnType<typeof Bun.serve>|undefined,stopped:Promise<void>|undefined,lockPath:string|undefined,instanceLock:string|undefined,timer:ReturnType<typeof setInterval>|undefined;const clients=new Set<string>();const browserClaims=new Map<string,{generation:number;disposed:boolean;ready:boolean}>();const pendingClients=()=>[...browserClaims.values()].some(claim=>!claim.disposed);let development:Awaited<ReturnType<typeof browserDevelopment>>|undefined,currentEvaluation=ev;
 const record={schemaVersion:1,targetId:ev.plan.targetId,instanceId:instance,epoch,planId:ev.plan.planId,endpoint:undefined as string|undefined,state:'starting',failure:undefined as string|undefined,path};
 const recordPublisher=createLaunchRecordPublisher(resolve(path,'launch.json'));
 let readyInFlight:Promise<void>|undefined,browserGeneration=0,browserReadyController=new AbortController(),startupCleanupFailed=false,nativeStarting=false,stopRequested=false;
 // Reserve the next incarnation before exposing it: stop must also join a pending bootstrap.
  const reserveBrowserGeneration=()=>{for(const claim of browserClaims.values()){claim.generation=browserGeneration;claim.disposed=false;claim.ready=false;}};
  const expectedStopCancellation=(value:unknown)=>stopRequested&&failureCode(value)==='E_CANCELLED';
 function context(key:string,signal=controller.signal):PluginContext{let resources=owners.get(key);if(!resources){resources=createResourceOwner();owners.set(key,resources);}return {resources,signal,targetId:ev.plan.targetId,instanceId:instance,epoch,log:(level,text)=>console.error(`[${level}] ${text.slice(0,65536)}`)};}
 function readyCancelled(value:unknown,signal:AbortSignal):boolean{try{return signal.aborted&&(failureCode(value)==='E_CANCELLED'||(value as {name?:unknown}|null)?.name==='AbortError');}catch{return false;}}
 const stop=():Promise<void>=>{
  if(stopped)return stopped;
  let succeed!:()=>void,fail!:(error:unknown)=>void;
  stopped=new Promise<void>((resolve,reject)=>{succeed=resolve;fail=reject;});
  void (async()=>{
   if(timer)clearInterval(timer);controller.abort();record.state='stopping';
   const errors:unknown[]=[];let stoppingPublished=false;
   try{await recordPublisher.publish(record);stoppingPublished=true;}catch(e){errors.push(e);}
   const pendingReady=readyInFlight;if(pendingReady)try{await pendingReady;}catch{/* The request handles readiness failure; cancellation is expected. */}
   const developmentDisposal=development?guardRejection(development.dispose()):undefined;
   if(pendingClients()){const deadline=Date.now()+5000;while(pendingClients()&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));if(pendingClients())errors.push(new Error('Browser disposal acknowledgement deadline; cleanup incomplete'));}
   try{await developmentDisposal;}catch(e){errors.push(e);}
   try{await server?.stop(false);}catch(e){errors.push(e);}
   for(const p of [...ev.plan.plugins].reverse())if(owners.has(p.key))try{await ev.hooks.get(p.key)?.quiesce?.(context(p.key));}catch(e){errors.push(e);}
   try{await runtime?.dispose();}catch(e){errors.push(e);}
   for(const owner of [...owners.values()].reverse())try{await owner[Symbol.asyncDispose]();}catch(e){errors.push(e);}
   // Keep reservations for explicit recovery if quiescence or the stopping record failed.
   if(stoppingPublished&&!errors.length&&!startupCleanupFailed)for(const lock of [lockPath,instanceLock])if(lock)try{await unlink(lock);}catch(e){errors.push(e);break;}
   if(errors.length){const detail=describeFailure(new AggregateError(errors,'Cleanup incomplete'));record.failure=[record.failure?.slice(0,32768),detail].filter(Boolean).join('; ').slice(0,65536);}
   record.state=errors.length||record.failure?'failed':'stopped';
   try{await recordPublisher.publish(record);}catch(e){errors.push(e);record.state='failed';record.failure??=describeFailure(e);}
   if(errors.length)throw new AggregateError(errors,'Launch cleanup failed');
  })().then(succeed,fail);
  return stopped;
 };
 const abort=()=>controller.abort();request.signal?.addEventListener('abort',abort,{once:true});if(request.signal?.aborted)abort();
 try{
 if(controller.signal.aborted)error('E_CANCELLED','Launch cancelled');
 const reservation=resolve(path,'..','active.lock');await acquireReservation(reservation,epoch,()=>{instanceLock=reservation;},{code:'E_INSTANCE_BUSY',message:'Instance is already reserved; stale locks require explicit recovery'});
 if(request.profile){if(!/^[a-z][a-z0-9.-]{0,63}$/.test(request.profile))error('E_PROFILE','Invalid profile');const profiles=resolve(ev.root,'.loop','profiles');await mkdir(profiles,{recursive:true});const profileLock=resolve(profiles,`${request.profile}.lock`);await acquireReservation(profileLock,JSON.stringify({instance,epoch}),()=>{lockPath=profileLock;},{code:'E_PROFILE_BUSY',message:'Profile is already owned; no fallback'});}
 // Publish ownership before potentially long trusted hooks. A stop request during
 // startup only aborts; the launch path joins initialization before releasing locks.
 await recordPublisher.publish(record);
 timer=setInterval(()=>{void Bun.file(resolve(path,'stop.request')).exists().then(present=>{if(!present)return;stopRequested=true;if(record.state==='starting')controller.abort();else if(['active','awaiting-browser','replacing'].includes(record.state))void stop().catch(console.error);});},100);
 for(const p of ev.plan.plugins){const hooks=ev.hooks.get(p.key);if(hooks&&(hooks.prepare||hooks.ready||hooks.quiesce)){const owned=context(p.key);await hooks.prepare?.(owned);}if(controller.signal.aborted)error('E_CANCELLED','Launch cancelled during prepare');}
 if(ev.plan.kind==='browser'){let activePath=resolve(path,'public');if(request.dev){development=await browserDevelopment({evaluation:ev,directory:resolve(path,'builds'),build:(candidate,output)=>buildBrowser(candidate,output,true),quiesce:async()=>{if(controller.signal.aborted)error('E_CANCELLED','Launch is stopping');const priorReady=readyInFlight,priorController=browserReadyController;browserGeneration++;record.state='replacing';priorController.abort();browserReadyController=new AbortController();try{await recordPublisher.publish(record);}catch(e){record.failure??=describeFailure(e);void stop().catch(console.error);throw e;}if(controller.signal.aborted)error('E_CANCELLED','Launch is stopping');const deadline=Date.now()+5000;while(pendingClients()&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));if(pendingClients())error('E_DEV_QUIESCE','Browser did not acknowledge old-generation disposal');if(priorReady)try{await priorReady;}catch(e){if(!readyCancelled(e,priorController.signal))throw e;}if(controller.signal.aborted)error('E_CANCELLED','Launch is stopping');},promote:candidate=>{if(controller.signal.aborted)error('E_CANCELLED','Launch is stopping');activePath=candidate.path;currentEvaluation=candidate.evaluation;record.planId=candidate.evaluation.plan.planId;reserveBrowserGeneration();record.state='awaiting-browser';},resume:async candidate=>{if(controller.signal.aborted)error('E_CANCELLED','Launch is stopping');activePath=candidate.path;currentEvaluation=candidate.evaluation;reserveBrowserGeneration();record.state='awaiting-browser';},diagnostic:message=>console.error(message)});}else activePath=(await buildBrowser(ev,activePath,true)).path;const options=ev.plan.kitOptions as any;const port=request.port??options.listen?.port??0;server=Bun.serve({hostname:'127.0.0.1',port,async fetch(req){const url=new URL(req.url);if(req.method==='POST'&&url.pathname.startsWith('/__loop/')&&req.headers.get('origin')&&req.headers.get('origin')!==url.origin)return new Response('Origin denied',{status:403});
if(req.method==='POST'&&url.pathname==='/__loop/ready'){const id=await req.text(),claim=browserClaims.get(id);if(!claim)return new Response('Readiness denied',{status:409});if(controller.signal.aborted)return Response.json({state:'stopping'});if(record.state==='replacing')return Response.json({state:'replacing'});if(claim.ready&&!claim.disposed||Number(req.headers.get('x-loop-generation')??0)!==browserGeneration)return new Response('Readiness denied',{status:409});if(record.state!=='awaiting-browser'||readyInFlight)return new Response('Readiness denied',{status:409});claim.generation=browserGeneration;claim.disposed=false;claim.ready=true;const generation=browserGeneration,readySignal=AbortSignal.any([controller.signal,browserReadyController.signal]);const admitted=()=>!readySignal.aborted&&record.state==='awaiting-browser'&&browserGeneration===generation&&browserClaims.get(id)===claim&&claim.generation===generation&&!claim.disposed;const ready=Promise.resolve().then(async()=>{await assertCurrent(currentEvaluation);for(const p of ev.plan.plugins){if(!admitted())error('E_CANCELLED','Readiness cancelled');await ev.hooks.get(p.key)?.ready?.(context(p.key,readySignal));}if(!admitted())error('E_CANCELLED','Readiness cancelled');await recordPublisher.publish({...record,state:'active'});if(!admitted())error('E_CANCELLED','Readiness cancelled');record.state='active';});readyInFlight=ready;try{await ready;return Response.json({state:'active'});}catch(e){if(readyCancelled(e,readySignal)){if(controller.signal.aborted)return Response.json({state:'stopping'});if(generation!==browserGeneration)return Response.json({state:'replacing'});}if(failureCode(e)!=='E_CANCELLED'||admitted()){record.failure??=describeFailure(e);if(!controller.signal.aborted)void stop().catch(console.error);}return new Response('Readiness failed',{status:500});}finally{if(readyInFlight===ready)readyInFlight=undefined;}}if(req.method==='POST'&&url.pathname==='/__loop/reload'){
 const id=await req.text(),claim=browserClaims.get(id);
 if(!request.dev||!development||!claim||claim.disposed||claim.generation!==Number(req.headers.get('x-loop-generation'))||record.state!=='active'||controller.signal.aborted)return new Response('Reload denied',{status:409});
 // The existing foreground owner serializes replacement; stop invalidates promotion.
 void development.reload().catch(e=>console.error(describeFailure(e)));return new Response('Reload requested',{status:202});
}
if(req.method==='POST'&&url.pathname==='/__loop/failed'){
 const claim=browserClaims.get(req.headers.get('x-loop-client')??'');
 if(!claim||claim.generation!==Number(req.headers.get('x-loop-generation')))return new Response('Failure denied',{status:409});
 record.failure=(await req.text()).slice(0,4096);void stop().catch(console.error);return new Response('Failed');
}
if(url.pathname==='/__loop/state')return Response.json({state:record.state,generation:browserClaims.get(req.headers.get('x-loop-client')??'')?.generation??browserGeneration});
if(req.method==='POST'&&['/__loop/client','/__loop/disposed'].includes(url.pathname)){
 const id=await req.text();if(!/^[a-f0-9-]{36}$/.test(id))return new Response('Bad client',{status:400});
 if(url.pathname==='/__loop/client'){
  if(!['awaiting-browser','active'].includes(record.state)||controller.signal.aborted||clients.size)return new Response('Inspect '+relative(ev.root,resolve(path,'launch.json')).replaceAll('\\','/')+' for the selected epoch and cleanup diagnostics.',{status:409});
  clients.add(id);browserClaims.set(id,{generation:browserGeneration,disposed:false,ready:false});
 }else{
  const claim=browserClaims.get(id);if(!claim||claim.generation!==Number(req.headers.get('x-loop-generation')??0))return new Response('Disposal denied',{status:409});
  claim.disposed=true;
 }
 return Response.json({state:record.state,generation:browserGeneration,dev:!!request.dev});
}const filename=url.pathname==='/'?'index.html':url.pathname.slice(1);if(filename.includes('/')||filename.includes('\\')||filename==='.'||filename==='..'||!['index.html','app.js','component-worker.js',...currentEvaluation.browserAssets.map(asset=>asset.path)].includes(filename))return new Response('Not found',{status:404});return new Response(Bun.file(resolve(activePath,filename)));}});record.endpoint=server.url.origin;}
 else if(ev.plan.kind==='desktop'||ev.plan.kind==='headless'){const modules:Record<string,any>={};for(const ref of [ev.plan.coordinator,ev.plan.application,...ev.plan.plugins.flatMap(p=>p.contributions.map(c=>c.entry))])modules[ref.specifier]=await import(ref.specifier.startsWith('.')?resolve(ev.root,ref.specifier):Bun.resolveSync(ref.specifier,ev.root));if(ev.plan.kind==='headless'){const bootstrap=modules[ev.plan.coordinator.specifier]?.[ev.plan.coordinator.export];if(typeof bootstrap!=='function')error('E_MODULE_EXPORT',ev.plan.coordinator.export);runtime=await bootstrap({plan:ev.plan,modules,signal:controller.signal});if(!runtime||typeof runtime.dispose!=='function')error('E_MODULE_EXPORT','Invalid headless runtime');}else{nativeStarting=true;runtime=await startNativeRuntime({plan:ev.plan,modules,root:ev.root,signal:controller.signal,instanceId:instance,epoch,profileDir:resolve(path,'profile'),deferHostStop:()=>nativeStarting,onClosed:()=>{if(nativeStarting){controller.abort();return;}void stop().catch(console.error);}});}}else error('E_COMPATIBILITY','Unsupported target kind');
 await assertCurrent(ev);if(controller.signal.aborted)error('E_CANCELLED','Launch cancelled before readiness');if(ev.plan.kind!=='browser'){
   // Publish the joinable promise before invoking hooks: a hook can synchronously close the backend.
   const ready=Promise.resolve().then(async()=>{for(const p of ev.plan.plugins){if(controller.signal.aborted)error('E_CANCELLED','Launch cancelled during readiness');await ev.hooks.get(p.key)?.ready?.(context(p.key));}if(controller.signal.aborted)error('E_CANCELLED','Launch cancelled before promotion');});
   readyInFlight=ready;void ready.catch(e=>{if(!expectedStopCancellation(e))record.failure??=describeFailure(e);});
   try{await ready;}finally{if(readyInFlight===ready)readyInFlight=undefined;}
  }if(controller.signal.aborted)error('E_CANCELLED','Launch cancelled before promotion');record.state=ev.plan.kind==='browser'?'awaiting-browser':'active';await recordPublisher.publish(record);if(controller.signal.aborted)error('E_CANCELLED','Launch cancelled during promotion');nativeStarting=false;return {endpoint:record.endpoint,stop,inspect:()=>record};
 }catch(primary){startupCleanupFailed=primary instanceof NativeStartupCleanupError||failureCode(primary)==='E_HEADLESS_CLEANUP';if(!expectedStopCancellation(primary))record.failure??=describeFailure(primary);try{await stop();}catch(cleanup){throw new AggregateError([primary,cleanup],'Startup and cleanup failed');}throw primary;}
}
