/** The trusted inspector owns activation. Providers can only propose one numeric extent. */
import { openGuest, type GuestArtifact } from '../../tooling/workbench-guests/browser.js';
import type { Panel, Snapshot } from '../../tooling/workbench/providers.js';
import './layout.css';

type Rpc = (op:string,data:Record<string,unknown>)=>Promise<any>;
type WorkerHandle = Awaited<ReturnType<typeof openGuest>>;
interface Live { id:string; worker:WorkerHandle; artifact:GuestArtifact; generation:number }
const workerUrl=new URL('/guest-worker.js',location.href);
const sample=(base:number,delta:number)=>({op:'interpret' as const,base,delta});
async function digest(data:string) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(data));
  return 'sha256:'+Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
}

export function mountLayout(root:HTMLElement,rpc:Rpc) {
  const mounts=(['history','source'] as const).map(panel=>slot(root,panel,rpc));
  return ()=>mounts.forEach(dispose=>dispose());
}

function slot(root:HTMLElement,panel:Panel,rpc:Rpc) {
  const history=panel==='history';
  const target=document.getElementById(history?'runs':'editor')!;
  const slider=history?document.querySelector<HTMLInputElement>('#height'):null;
  if (slider) slider.disabled=true;
  const box=document.createElement('section');
  box.dataset.panel=panel;
  box.innerHTML=`<h3>${history?'Run history':'Source editor'}</h3>
    <p class="live" role="status"></p>
    <div><button data-cmd="minus">−10</button><button data-cmd="plus">+10</button>
    <button data-cmd="grant">Revoke</button><button data-cmd="refresh">Reopen</button></div>
    <details open><summary>Edit behavior</summary>
    <label>Language <select class="language"><option value="rust">Rust</option><option value="typescript">TS · AssemblyScript</option></select></label>
    <label>Gain <select class="gain"><option value="1">1×</option><option value="2">2×</option></select></label>
    <pre class="source"></pre>
    <button data-cmd="compile">Compile draft</button><button data-cmd="cancel">Discard</button>
    <button data-cmd="rollback">Stage previous</button>
    <div class="pair" hidden><p>Send only the displayed template to the paired desktop via the private queue. No workspace files or grants.</p>
      <button data-cmd="submit-paired">Send for build</button>
      <button data-cmd="check-paired">Find matching build</button>
      <button data-cmd="stage-paired" disabled>Stage verified output</button>
      <p class="delivery" role="status"></p></div>
    <p class="preview"></p><button data-cmd="activate" disabled>Approve switch</button></details>
    <details><summary>Release, permissions &amp; journal</summary><pre class="pins"></pre></details>
    <p class="error" role="alert"></p>`;
  root.append(box);
  const node=(key:string)=>box.querySelector<HTMLElement>('.'+key)!;
  const button=(cmd:string)=>box.querySelector<HTMLButtonElement>(`[data-cmd="${cmd}"]`)!;
  const language=node('language') as HTMLSelectElement, gain=node('gain') as HTMLSelectElement;
  if (!history) language.value='typescript';
  const send=(action:string,data:Record<string,unknown>={})=>rpc('provider',{action,panel,...data});
  let live:Live|undefined, staged:Live|undefined, state:Snapshot;
  let review:{head:number;release:string;preview:number}|undefined;
  let busy=false,stopped=false,sourceDigest='',sourceEpoch=0;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let signal=new AbortController();
  let revoking=false;
  button('grant').disabled=true;
  const settings=()=>({language:language.value,gain:Number(gain.value)});
  let paired:{id:string;digest:string;sourceDigest:string;head:number}|undefined;
  function clearPair(){
    paired=undefined;button('stage-paired').disabled=true;
    node('delivery').textContent='';
  }
  async function loadSource() {
    const epoch=++sourceEpoch;
    clearPair();
    if (review || staged) {
      review=undefined;button('activate').disabled=true;
      node('preview').textContent='Edited since preview · compile again or reopen the staged source';
    }
    sourceDigest='';
    const result=await send('source',settings());
    if (epoch!==sourceEpoch || stopped) return;
    if (await digest(result.source)!==result.sourceDigest) throw Error('E_SOURCE_PIN');
    if (epoch===sourceEpoch) {sourceDigest=result.sourceDigest;node('source').textContent=result.source;}
  }
  async function open(id:string,generation:number) {
    const lease=signal.signal;
    const artifact:GuestArtifact=await send('download',{release:id});
    if (await digest(JSON.stringify(artifact))!==id || artifact.imports.length) throw Error('E_RELEASE_PIN');
    const worker=await openGuest(artifact,workerUrl,lease);
    if (lease.aborted) {worker.dispose();lease.throwIfAborted();}
    return {id,worker,artifact,generation};
  }
  function describe(entry?:Live) {
    if (!entry) return null;
    const {bytesBase64,plan,adapters,...pins}=entry.artifact;
    return {id:entry.id, ...pins, byteLength:atob(bytesBase64).length, imports:plan.imports, worker:entry.worker.inspect()};
  }
  function render() {
    if (slider || state.release) target.style.height=state.px+'px';
    if (slider) slider.value=String(state.px);
    if (!history && state.release) target.style.resize='none';
    const title=state.revoked?'Revoked':live?`${live.artifact.language} ×${live.artifact.gain}`:'Host default';
    node('live').textContent=`${title} · ${state.px}px · generation ${state.generation} · edit ${state.head}`;
    button('grant').textContent=state.revoked?'Restore access':'Revoke';
    button('grant').disabled=revoking;
    button('plus').disabled=button('minus').disabled=!live;
    button('compile').disabled=state.revoked;
    button('rollback').disabled=!state.previous || state.revoked;
    button('activate').disabled=!review;
  }
  async function refresh() {
    clearTimeout(timer);
    review=undefined;
    button('activate').disabled=true;
    staged?.worker.dispose(); staged=undefined;
    const lease=signal.signal;
    const epoch=sourceEpoch;
    const info=await send('inspect');
    if (stopped || lease.aborted) return;
    state=info.state;
    node('pair').hidden=!info.paired;
    if(state.revoked || paired?.head!==state.head) clearPair();
    button('submit-paired').disabled=button('check-paired').disabled=state.revoked;
    if (live && (state.revoked || state.release!==live.id || live.generation!==state.generation || live.worker.inspect().closed)) {
      live.worker.dispose();live=undefined;
    }
    if (!state.revoked && state.release && !live) live=await open(state.release,state.generation);
    render();
    node('error').textContent=info.error??'';
    node('preview').textContent=info.building?'Compiling privately · active layout unchanged':'No staged changes';
    if (info.building) timer=setTimeout(()=>void perform(refresh),500);
    if (state.revoked && state.orphan) node('preview').textContent=`Revoked · orphan ${state.orphan.release.slice(7,19)} · no activation rights`;
    if (info.draft && !state.revoked) {
      const {release,preview,base,elapsed,rollback}=info.draft;
      staged=await open(release,state.generation+1);
      const request=sample(state.px,10);
      const result=await staged.worker.interpret(request);
      if (base!==state.head || preview!==result.value) throw Error('E_PREVIEW_MISMATCH');
      const before=live?(await live.worker.interpret(request)).value:state.px+10;
      lease.throwIfAborted();
      if (epoch!==sourceEpoch) throw Error('Source changed during preview');
      const artifact=staged.artifact;
      const pin=await digest(artifact.source);
      lease.throwIfAborted();
      if (epoch!==sourceEpoch || pin!=='sha256:'+artifact.sourceSha256) throw Error('E_SOURCE_PIN');
      // A reopened release supersedes outstanding editor reads, including in-flight digest checks.
      ++sourceEpoch;
      language.value=artifact.language; gain.value=String(artifact.gain);
      node('source').textContent=artifact.source; sourceDigest=pin;
      review={head:base,release,preview};
      node('preview').textContent=`${rollback?'Undo':'Draft'} ${staged.artifact.language} ×${staged.artifact.gain} · ${release.slice(7,19)} · ${Math.round(elapsed)}ms\n+10: ${before}px → ${result.value}px · saved ${state.px}px unchanged`;
      render();
    }
    node('pins').textContent=JSON.stringify({authority:'Local reviewed templates · no guest imports · numeric layout proposals only',live:describe(live),draft:describe(staged),orphan:state.orphan,events:info.events},null,2);
  }
  async function perform(run:()=>Promise<void>) {
    if (stopped || busy || revoking) return;
    const lease=signal.signal;
    busy=true;
    if (slider) slider.disabled=true;
    box.setAttribute('aria-busy','true');
    node('error').textContent='';
    try { await run(); } catch(e) {
      if (!lease.aborted) node('error').textContent=`${String(e)} · Reopen to refresh the panel`;
    } finally {
      busy=false;box.removeAttribute('aria-busy');
      if (slider && state) slider.disabled=false;
    }
  }
  function on(cmd:string,run:()=>Promise<void>) {button(cmd).onclick=()=>void perform(run);}
  async function pairedBuild(submit:boolean) {
    const epoch=sourceEpoch,head=state.head,pin=sourceDigest;
    if(state.revoked || !pin) throw Error('Wait for the reviewed source');
    clearPair();
    node('delivery').textContent=submit?'Sending displayed source…':'Looking up matching builds…';
    const jobs:import('../../tooling/cloud-compiler/contract.js').Build[]=submit?
      [await rpc('cloud',{action:'layout',source:node('source').textContent,key:crypto.randomUUID()})]:await rpc('cloud',{action:'list'});
    if(stopped || revoking || epoch!==sourceEpoch || state.head!==head) return;
    const job=jobs.find(j=>'profile' in j.pins && j.pins.profile==='layout-v1' && `sha256:${j.source_sha256}`===pin);
    node('delivery').textContent=job?`${job.status} · ${job.id} · ${job.digest??'Check Cloud builds for progress'}`:'No matching build';
    if(job?.status==='succeeded' && job.digest){
      paired={id:job.id,digest:job.digest,head,sourceDigest:pin};button('stage-paired').disabled=false;
    }
  }
  on('submit-paired',()=>pairedBuild(true));
  on('check-paired',()=>pairedBuild(false));
  on('stage-paired',async()=>{
    if(!paired || paired.head!==state.head || paired.sourceDigest!==sourceDigest) throw Error('Find the current build first');
    const {id,digest}=paired;
    clearPair();
    await send('compile',{head:state.head,...settings(),sourceDigest,paired:{id,digest}});await refresh();
  });
  on('compile',async()=>{
    if (!sourceDigest) throw Error('Wait for the reviewed source');
    await send('compile',{head:state.head,...settings(),sourceDigest});await refresh();
  });
  if (slider) {
    slider.oninput=()=>{target.style.height=slider.value+'px';};
    slider.onchange=()=>void perform(async()=>{
      try {await send('resize',{head:state.head,px:slider.valueAsNumber});}
      catch(error) {render();throw error;}
      await refresh();
    });
  }
  on('refresh',refresh);
  on('activate',async()=>{
    if (!review || !staged) throw Error('E_NOT_PREVIEWED');
    const next=await send('activate',{...review});
    if (stopped || revoking || !staged) return;
    live?.worker.dispose(); live=staged; staged=undefined; state=next;
    await refresh();
  });
  for (const action of ['cancel','rollback']) on(action,async()=>{await send(action,{head:state.head});await refresh();});
  for (const delta of [-10,10]) on(delta>0?'plus':'minus',async()=>{
    if (!live) throw Error('E_NOT_LIVE');
    const {head,px}=state;
    const {value}=await live.worker.interpret(sample(px,delta));
    if (stopped) return;
    await send('adjust',{head,delta,result:value});await refresh();
  });
  // The host's escape route must work even while a Worker is loading or calling.
  button('grant').onclick=async()=>{
    if (!state || stopped || revoking) return;
    if (state.revoked) return perform(async()=>{await send('restore',{head:state.head});await refresh();});
    revoking=true;button('grant').disabled=true;
    const head=state.head;
    signal.abort();clearTimeout(timer);review=undefined;
    live?.worker.dispose();live=undefined;staged?.worker.dispose();staged=undefined;
    button('activate').disabled=button('plus').disabled=button('minus').disabled=true;
    node('preview').textContent='Revoking access…';
    try {
      state=await send('revoke',{head});
      if (stopped) return;
      signal=new AbortController();
      await refresh();
    } catch(e) {
      signal=new AbortController();
      node('error').textContent=`Revoke not confirmed: ${String(e)} · Reopen and check before continuing`;
    } finally {revoking=false;button('grant').disabled=false;}
  };
  language.onchange=gain.onchange=()=>void loadSource().catch(e=>{node('error').textContent=String(e);});
  void perform(async()=>{await loadSource();await refresh();});
  return ()=>{stopped=true;clearTimeout(timer);signal.abort();live?.worker.dispose();staged?.worker.dispose();};
}
