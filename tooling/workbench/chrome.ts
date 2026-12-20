import { serve } from './serve.js';
import { join } from 'node:path';
const [configFile, evidence] = Bun.argv.slice(2);
if (!configFile || !evidence) throw Error('Expected session config and evidence directory');
const host=await serve(await Bun.file(configFile).json());
try {
  const child=Bun.spawn(['node','--experimental-strip-types',join(import.meta.dir,Bun.argv[4]==='layout'?'layout-trial.mjs':'trial.ts'), evidence],{
    stdout:'inherit', stderr:'inherit', stdin:'ignore', env:{...process.env,WORKBENCH_URL:host.url},
  });
  process.exitCode=await child.exited;
} finally {await host.dispose();}
