/** Internal owning-document lifecycle. A native refresh cannot inherit this claim. */
export async function runBrowserLive(load:()=>Promise<{activate(signal:AbortSignal):Promise<{dispose():Promise<void>}>}>) {
 const client=crypto.randomUUID();
 const status=document.createElement('p');status.setAttribute('role','status');document.body.prepend(status);
 const show=(text:string)=>{status.textContent=text;};
 const recovery='Return to the owning tab and use Reload. If that document was lost, explicitly stop the instance and inspect its diagnostic/recovery record. An incomplete stop is not disposal: do not clear locks or claim cleanup succeeded; resolve outstanding resources before explicit recovery and a fresh launch.';
 const admitted=await fetch('/__loop/client',{method:'POST',body:client});
 if(!admitted.ok){show('Browser ownership denied ('+admitted.status+'). '+await admitted.text()+' '+recovery);return;}
 let generation=0,controller:AbortController|undefined,runtime:{dispose():Promise<void>}|undefined;
 let boot:Promise<void>|undefined,cleanup:Promise<void>|undefined,closed=false,busy=false;
 const post=(route:string,body:string=client)=>fetch('/__loop/'+route,{method:'POST',body,headers:{'x-loop-client':client,'x-loop-generation':String(generation)}});
 const dispose=()=>cleanup??=(async()=>{controller?.abort();await boot;await runtime?.dispose();const ack=await post('disposed');if(!ack.ok)throw new Error('Disposal acknowledgement denied');})();
 const fail=async(error:unknown)=>{closed=true;show('Browser lifecycle failed: '+String(error)+'. '+recovery);await post('failed',String(error).slice(0,4096)).catch(()=>{});};
 const start=async(next:number)=>{
  generation=next;cleanup=undefined;runtime=undefined;controller=new AbortController();
  boot=(async()=>{const module=await load();runtime=await module.activate(controller!.signal);})();
  try {
   await boot;
   if(closed||generation!==next)return;
   const ready=await post('ready');
   if(generation!==next)return;
   if(!ready.ok)throw new Error('Coordinator readiness failed');
   const ack=await ready.json();
   if(closed||generation!==next)return;
   if(ack.state==='active')show('Browser active');
   else if(ack.state==='replacing')await dispose();
   else if(ack.state==='stopping'){
    // Disposed is the last request: the owner can close its socket immediately.
    closed=true;
    clearInterval(poll);
    await pendingState;
    await dispose();
    show('Browser cleanup acknowledged');
   }else throw new Error('Invalid readiness acknowledgement');
  }
  catch(error){if(generation!==next)return;controller.abort();try{if(runtime)await dispose();}catch(cleanupError){await fail(cleanupError);return;}await fail(error);}
 };
 const initial=await admitted.json();
 let restartQueue:Promise<void>=Promise.resolve();
 const restart=(reason?:unknown)=>{
  const next=restartQueue.then(async()=>{
   if(closed)throw new Error('Browser lifecycle closed');
   controller?.abort(reason);
   await boot;
   await runtime?.dispose();
   runtime=undefined;
   await start(generation);
  });
  restartQueue=next.then(()=>{},()=>{});
  return next;
 };
 (globalThis as Record<string,unknown>).__loopLifecycle={restart,dispose,getGeneration:()=>generation};
 if(initial.dev){const reload=document.createElement('button');reload.type='button';reload.textContent='Reload';reload.addEventListener('click',()=>{reload.disabled=true;void post('reload').then(async response=>{if(!response.ok)throw new Error(await response.text());}).catch(error=>show('Reload unavailable: '+String(error)+'. '+recovery)).finally(()=>{reload.disabled=false;});});document.body.prepend(reload);}
 let pendingState: Promise<{state:string;generation:number}>|undefined;
 const poll=setInterval(()=>{if(busy||closed)return;busy=true;void(async()=>{
  try{
   pendingState=fetch('/__loop/state',{cache:'no-store',headers:{'x-loop-client':client}}).then(reply=>reply.json());
   const state=await pendingState;
   if(closed)return;
   if(state.state==='replacing'){show('Reloading: awaiting cleanup');await dispose();}
   else if(state.state==='awaiting-browser'&&state.generation!==generation){await dispose();if(!closed)void start(state.generation);}
   else if(!['active','starting','awaiting-browser'].includes(state.state)){closed=true;await dispose();if(state.generation!==generation){
    // The coordinator reserved a successor, but stop won before its bootstrap.
    generation=state.generation;controller=undefined;runtime=undefined;boot=undefined;cleanup=undefined;await dispose();
   }show(state.state==='stopping'?'Browser cleanup acknowledged':'Browser closed; inspect the launch diagnostic');}
  }catch(error){if(!closed||cleanup)await fail(error);}finally{busy=false;pendingState=undefined;if(closed)clearInterval(poll);}
 })();},100);
 void start(initial.generation);
}
