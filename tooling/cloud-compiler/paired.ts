/** Explicit operator opt-in, trusted prewarmed desktop only. No user-supplied
 * native source reaches the compiler, even from a misconfigured queue. */
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildLayout, layoutPins } from './layout-build.js';
import { dispatch, type WorkerOptions } from './dispatch.js';

export async function runPaired(options:WorkerOptions={}) {
  const env=options.env??process.env;
  const root=env.LOOP_LAYOUT_ROOT,asc=env.WORKBENCH_ASC;
  if(!root||!asc||!isAbsolute(root)||!isAbsolute(asc))throw Error('Missing reviewed toolchain');
  return dispatch(options,{
    pins:async()=>({profile:'layout-v1',recipes:layoutPins}),
    async compile(source,_tools,signal){
      try {
        const result=await buildLayout(source,{root,asc,signal});
        return {bytes:Buffer.from(result.bytesBase64,'base64')};
      } catch {
        // Do not hand the queue a compiler diagnostic containing host details.
        // Aborting execFile confirms neither Cargo descendants nor a reusable
        // target directory. Retire this supervisor even on cancellation.
        return {code:'dependency'};
      }
    },
    request:fetch,
    wait:(ms,signal)=>delay(ms,undefined,{signal}).catch(()=>{}),
  });
}
if(import.meta.main){
  const controller=new AbortController();
  process.once('SIGINT',()=>controller.abort());
  process.once('SIGTERM',()=>controller.abort());
  if(process.argv.length!==2)process.exit(1);
  try{await runPaired({signal:controller.signal});}catch{process.exitCode=1;}
}
