// Optional host-owned receipt store, never a workspace-selected location.
import {createHash} from 'node:crypto';
import {realpathSync,readFileSync,writeFileSync} from 'node:fs';
import {isAbsolute,join,relative,sep} from 'node:path';
import {Journal} from './journal';

export function openOwner(directory:string, workspace:string){
  if (!isAbsolute(directory)) throw Error('Use an absolute user-private run directory');
  const base=realpathSync(directory), rel=relative(workspace,base);
  if (!isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+sep)) throw Error('Run directory must be outside workspace');
  const scope=createHash('sha256').update(workspace).digest('hex');
  const db=new Journal(join(base,scope+'.sqlite'));
  const readGrant=(run:string)=>{
    if(typeof run!=='string'||!/^[a-f0-9-]{36}$/.test(run)) throw Error('Invalid run');
    return join(base,`${scope}.${run}.view`);
  };
  return {
    async execute(proposal:Parameters<Journal['create']>[0],inspect:()=>Promise<unknown>){
      const {run,view,execute}=db.create(proposal);
      // Only the read capability survives a server restart. Never export a bearer to the browser.
      writeFileSync(readGrant(run),view,{mode:0o600,flag:'wx'});
      const lease=db.lease(run,execute,60_000);
      db.dispatch(lease,execute);
      try {
        db.output(lease,execute,await inspect());
        const receipt=db.promote(run,execute,run);
        return {...receipt,runId:run};
      } finally { db.revoke(run,execute,execute); }
    },
    view(run:string){
      const {state,epoch,result}=db.view(run,readFileSync(readGrant(run),'utf8'));
      return {run,state,epoch,digest:result?.digest??null};
    },
    close(){db.close();}
  };
}
