// Disposable loopback adapter. The trusted owner holds the journal and controls
// lifetime. Only a locally approved immutable inspection can be promoted.
import { Journal } from './journal';

export function serveRun(journal:Journal, run:string, ttlMs:number) {
  if(!Number.isSafeInteger(ttlMs)||ttlMs<1||ttlMs>300_000) throw Error('invalid lifetime');
  let stopped=false;
  const deadline=Date.now()+ttlMs;
  const active=()=>!stopped && Date.now()<deadline;
  const watchers=new Set<()=>void>();
  const notify=()=>{for(const wake of [...watchers]) wake();};
  const server=Bun.serve({hostname:'127.0.0.1', port:0, maxRequestBodySize:256,idleTimeout:10,
    async fetch(req,server){
      const deny=(status=403)=>new Response(null,{status});
      const url=new URL(req.url);
      if(!active()||req.headers.get('host')!==`127.0.0.1:${server.port}`||req.headers.has('origin')||
          url.pathname!==`/runs/${run}`||req.method!=='POST') return deny();
      const auth=req.headers.get('authorization')?.match(/^Bearer ([a-f0-9]{64})$/);
      if(!auth) return deny();
      const key=auth[1]!;
      try{
        const {action,request}=await req.json();
        if(!active())return deny();
        journal.view(run,key);
        if(action==='promote'){
          if(typeof request!=='string'||!/^[a-z0-9-]{1,64}$/.test(request)) return deny(400);
          journal.promote(run,key,request);
          notify();
        }else if(action==='watch'){
          if(watchers.size>=16)return deny(429);
          // Bounded long poll. Revalidate view authority after every wake.
          await new Promise<void>(resolve=>{
            const wake=()=>{clearTimeout(timer); watchers.delete(wake);req.signal.removeEventListener('abort',wake);resolve();};
            const timer=setTimeout(wake,250);
            watchers.add(wake);req.signal.addEventListener('abort',wake,{once:true});
            if(req.signal.aborted)wake();
          });
        }else if(action!=='view') return deny(400);
        if(!active()||req.signal.aborted)return deny();
        const {state,epoch,result}=journal.view(run,key);
        return Response.json({schemaVersion:1,run,state,epoch,digest:result?.digest??null,present:true,expires:deadline},
          {headers:{'cache-control':'no-store'}});
      }catch{return deny();}
    }
  });
  let closing:Promise<void>|undefined;
  function stop(){
    if(!closing){stopped=true;clearTimeout(expiry);notify();closing=server.stop(true);}
    return closing;
  }
  const expiry=setTimeout(stop,ttlMs);
  return {url:new URL(`/runs/${run}`,server.url).href,stop,get watchers(){return watchers.size;},get active(){return active();}};
}
