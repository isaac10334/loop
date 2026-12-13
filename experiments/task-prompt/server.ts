// Internal consumer only. The workspace cannot select a binary or an endpoint.
import {realpathSync} from 'node:fs';
import {model} from './model';
const [binary,root,port='41731']=Bun.argv.slice(2);
if (!binary || !root) throw Error('bun experiments/task-prompt/server.ts <trusted-loop-exe> <workspace> [port]');
const cli=realpathSync(binary), workspace=realpathSync(root);
const {provider,stream}=model(process.env.LOOP_OLLAMA_ORIGIN,process.env.LOOP_OLLAMA_MODEL);
const view=crypto.randomUUID();
const dir=import.meta.dir;
const bundle=await Bun.build({entrypoints:[dir+'/client.ts'],target:'browser'});
if(!bundle.success) throw new AggregateError(bundle.logs);
const meta=Bun.escapeHTML(JSON.stringify({workspace,provider,view}));
const html=(await Bun.file(dir+'/index.html').text()).replace('</head>',()=>`<meta name="loop" content="${meta}"></head>`);
const pending=new Map<string,string>();
async function inspect(signal:AbortSignal,pin?:string) {
  signal.throwIfAborted();
  const argv=[cli,'task',pin?'run':'plan','inspect','--root',workspace,'--json',...(pin?['--expect',pin]:[])];
  const p=Bun.spawn(argv,{stdout:'pipe',stderr:'pipe',stdin:'ignore'});
  const stop=()=>p.kill();
  signal.addEventListener('abort',stop,{once:true});
  try {
    const [code,text]=await Promise.all([p.exited,new Response(p.stdout).text(),new Response(p.stderr).text()]);
    signal.throwIfAborted();
    if(code || text.length>65536) throw Error('Workspace changed or invalid; inspect the root and preview again.');
    return JSON.parse(text);
  } finally { signal.removeEventListener('abort',stop); }
}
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
      if(path==='/plan') {
        const proposal=await inspect(req.signal);
        const action={id:crypto.randomUUID(),argv:[cli,'task','run','inspect','--root',workspace,'--json','--expect',proposal.digest],...proposal};
        if(pending.size>=32) pending.delete(pending.keys().next().value!);
        pending.set(action.id,JSON.stringify(action));
        return Response.json(action);
      }
      if(path==='/run') {
        if(pending.get(body.id)!==JSON.stringify(body)) return new Response('Stale approval',{status:409});
        pending.delete(body.id);
        return Response.json(await inspect(req.signal,body.digest));
      }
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
