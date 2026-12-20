/** Headless access to exactly the operations mounted in the workbench. */
import { openSession, type Configuration } from './session.js';
const [file,op,revision] = Bun.argv.slice(2);
if (!file || !op || !['inspect','run','reconcile'].includes(op)) {
  console.log('bun tooling/workbench/check.ts SESSION inspect | run REVISION | reconcile REVISION');
  process.exit(op === '--help' || file === '--help' ? 0 : 2);
}
const host = await openSession(await Bun.file(file).json() as Configuration);
try {
  if (op === 'inspect') console.log(JSON.stringify(await host({op})));
  else {
    if (!revision) throw Error('Pass the exact revision returned by inspect');
    process.once('SIGINT',()=>void host({op:'cancel'}));
    await host({op:'run',revision});
    const run=await host.join();
    if(run?.status!=='passed') process.exitCode=1;
    const reconcile=op==='reconcile' && run?.status==='passed' ? await host({op,revision}) : undefined;
    console.log(JSON.stringify({run,reconcile}));
  }
} catch(error) {console.error(String(error));process.exitCode=1;}
