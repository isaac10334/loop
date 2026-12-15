// Internal consumer only. The workspace cannot select a binary or an endpoint.
import {realpathSync} from 'node:fs';
import {model} from './model';
import {FixtureFlow} from './change/flow';
const args=Bun.argv.slice(2), clean=args.includes('--clean');
const [binary,root,port='41731']=args.filter(arg=>arg!=='--clean');
const fixture=new FixtureFlow();
if (!binary || !root) throw Error('bun experiments/task-prompt/server.ts <trusted-loop-exe> <workspace> [port]');
import {openOwner} from './journal/owner';
const cli=realpathSync(binary), workspace=realpathSync(root);
const owner=!clean && process.env.LOOP_PROMPT_RUN_DIR ? openOwner(process.env.LOOP_PROMPT_RUN_DIR,workspace) : undefined;
const {provider,stream}=model(process.env.LOOP_OLLAMA_ORIGIN,process.env.LOOP_OLLAMA_MODEL);
const view=crypto.randomUUID();
const dir=import.meta.dir;
const bundle=await Bun.build({entrypoints:[dir+'/client.ts'],target:'browser'});
if(!bundle.success) throw new AggregateError(bundle.logs);
const meta=Bun.escapeHTML(JSON.stringify({workspace,provider,view,clean}));
const html=(await Bun.file(dir+'/index.html').text()).replace('</head>',()=>`<meta name="loop" content="${meta}"></head>`);
const pending=new Map<string,string>();
const validId=(id:unknown): id is string => typeof id==='string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
async function command(argv:string[],signal:AbortSignal) {
  signal.throwIfAborted();
  const p=Bun.spawn(argv,{stdout:'pipe',stderr:'pipe',stdin:'ignore'});
  const stop=()=>p.kill();
  signal.addEventListener('abort',stop,{once:true});
  try {
    const [code,text]=await Promise.all([p.exited,new Response(p.stdout).text(),new Response(p.stderr).text()]);
    signal.throwIfAborted();
    if(code || text.length>65536) throw Error('Workspace changed or invalid');
    return JSON.parse(text);
  } finally { signal.removeEventListener('abort',stop); }
}
async function list(signal:AbortSignal) {
  const catalog=await command([cli,'task','list','--root',workspace,'--json'],signal);
  if(catalog.schemaVersion!==1 || !Array.isArray(catalog.tasks)) throw Error('Invalid catalog');
  return catalog;
}
async function select(id:unknown,signal:AbortSignal) {
  if(!validId(id)) throw Error('Invalid task id');
  const catalog=await list(signal);
  const matches=catalog.tasks.filter((t:any)=>t.id===id);
  if(matches.length!==1 || matches[0].provider!=='local:manifest@1' || matches[0].unavailable != null || !Array.isArray(matches[0].args) || matches[0].args.length) throw Error('Task is not an available read-only binding');
  return id;
}
const argv=(verb:'plan'|'run',id:string,pin?:string)=>[cli,'task',verb,id,'--root',workspace,'--json',...(pin?['--expect',pin]:[])];
const host=`127.0.0.1:${port}`;
const server=Bun.serve({hostname:'127.0.0.1',port:Number(port),maxRequestBodySize:65536,idleTimeout:120,
  async fetch(req) {
    if(req.headers.get('host')!==host) return new Response('Unknown host',{status:403});
    const path=new URL(req.url).pathname;
    if(req.method==='GET') {
      if(path==='/') return new Response(html,{headers:{'content-type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'"}});
      if(path==='/client.js') return new Response(bundle.outputs[0]);
      if(path==='/style.css') return new Response(Bun.file(dir+'/style.css'));
    }
    if(req.method!=='POST'||req.headers.get('origin')!==`http://${host}`||req.headers.get('x-loop-view')!==view) return new Response('Denied',{status:403});
    try {
      const body=await req.json();
      if(path==='/change/start') return Response.json(await fixture.start(body.variant));
      if(path==='/change/approve') {
        req.signal.throwIfAborted();
        const stop=()=>{ void fixture.stop(); }; req.signal.addEventListener('abort',stop,{once:true});
        try { return Response.json(await fixture.approve(body.gate)); }
        finally { req.signal.removeEventListener('abort',stop); }
      }
      if(path==='/change/stop') { await fixture.stop(); return Response.json({stage:'stopped'}); }
      if(clean && ['/list','/plan','/run'].includes(path)) return new Response('Extensions disabled by --clean',{status:403});
      if(path==='/list') return Response.json(await list(req.signal));
      if(path==='/plan') {
        const id=await select(body.id,req.signal);
        const proposal=await command(argv('plan',id),req.signal);
        if(proposal.plan?.id!==id || proposal.plan?.provider!=='local:manifest@1' || proposal.plan?.unavailable != null || proposal.plan?.args?.length!==0 || !/^[a-f0-9]{64}$/.test(proposal.digest)) throw Error('Invalid plan');
        const action={...proposal,id:crypto.randomUUID(),argv:argv('run',id,proposal.digest)};
        if(pending.size>=32) pending.delete(pending.keys().next().value!);
        pending.set(action.id,JSON.stringify(action));
        return Response.json(action);
      }
      if(path==='/run') {
        if(typeof body.id!=='string' || pending.get(body.id)!==JSON.stringify(body)) return new Response('Stale approval',{status:409});
        pending.delete(body.id);
        const id=await select(body.plan.id,req.signal);
        const inspect=()=>command(argv('run',id,body.digest),req.signal);
        const {schemaVersion,plan,digest}=body;
        return Response.json(owner ? await owner.execute({schemaVersion,plan,digest},inspect) : await inspect());
      }
      if(path==='/receipt' && owner) return Response.json(owner.view(body.run));
      if(path==='/stream' && typeof body.prompt==='string' && body.prompt.length<=16000) {
        async function* events(){
          try { for await(const event of stream(body.prompt,req.signal)) yield JSON.stringify(event)+'\n'; }
          catch { yield JSON.stringify({type:req.signal.aborted?'cancel':'error',text:'Provider interrupted; no fallback.'})+'\n'; }
        }
        return new Response(events(),{headers:{'Content-Type':'application/x-ndjson'}});
      }
    } catch { return new Response('Invalid request or changed workspace. Preview again.',{status:409}); }
    return new Response('Not found',{status:404});
  }
});
console.log(server.url.href,workspace,provider);
