/** Package evaluator/catalog assets with source and artifact identities; no runtime install step. */
import { resolve } from 'node:path';
const root=resolve(import.meta.dir,'..');
async function run(args:string[]) {const child=Bun.spawn(args,{cwd:root,stdout:'inherit',stderr:'inherit'});if(await child.exited)throw new Error(`Asset command failed: ${args.join(' ')}`);}
await run(['bun','crates/loop-cli/host-tools/build.ts']);
await run(['bun','build','crates/loop-cli/host-tools/skills/cli.ts','--target=bun','--outfile','crates/loop-cli/assets/skills.mjs']);
const sha=(bytes:Uint8Array)=>new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
const sources:Record<string,string>={};
for(const glob of ['crates/loop-cli/host-tools/**/*.ts','crates/loop-cli/templates/**/*','skills/**/*','packages/*/dist/**/*']) for await(const path of new Bun.Glob(glob).scan({cwd:root,onlyFiles:true})) {
 if(path.includes('/node_modules/')||path.includes('\\node_modules\\'))continue;
 const portable = path.replaceAll('\\','/');
 // Retired packages may leave ignored dist trees in a long-lived checkout.
 const owner = /^(packages\/[^/]+)\/dist\//.exec(portable)?.[1];
 if (owner && !(await Bun.file(resolve(root, owner, 'package.json')).exists())) continue;
 sources[portable]=sha(new Uint8Array(await Bun.file(resolve(root,path)).arrayBuffer()));
}
for(const [source,target] of [['contracts/host-kit-protocol-golden.json','protocol-golden.json'],['scripts/manage.ps1','manage.ps1'],['rust-toolchain.toml','rust-toolchain.toml'],['contracts/application/wit/application.wit','application.wit'],['contracts/game/wit/game.wit','game.wit']]) {
 const bytes=await Bun.file(resolve(root,source!)).bytes();
 sources[source!]=sha(bytes);
 await Bun.write(resolve(root,'crates/loop-cli/assets',target!),bytes);
}
const starter = 'examples/moonbit-check';
const moonbit: Record<string,string> = {};
for (const path of ['pins.json','prepare.ps1','cases.json','check.mbt','component/wit/contract.wit']) {
  const source = `${starter}/${path}`;
  const bytes = await Bun.file(resolve(root,source)).bytes();
  sources[source] = sha(bytes);
  moonbit[path] = new TextDecoder().decode(bytes).replaceAll('\r\n','\n');
}
for (const world of ['panel', 'parent']) {
  const source = `contracts/task-panel/wit/${world}.wit`;
  const contract = await Bun.file(resolve(root, source)).bytes();
  sources[source] = sha(contract);
  moonbit[`${world}.wit`] = new TextDecoder().decode(contract);
}
await Bun.write(resolve(root,'crates/loop-cli/assets/moonbit.json'), JSON.stringify(moonbit,null,2)+'\n');
const artifacts:Record<string,{bytes:number;sha256:string}>={};
for(const path of ['host-tools/dist/worker.js','assets/skills.mjs','assets/protocol-golden.json','assets/manage.ps1','assets/rust-toolchain.toml','assets/application.wit','assets/game.wit','assets/moonbit.json']) {const bytes=new Uint8Array(await Bun.file(resolve(root,'crates/loop-cli',path)).arrayBuffer());artifacts[path]={bytes:bytes.length,sha256:sha(bytes)};}
for await(const path of new Bun.Glob('templates/**/*').scan({cwd:resolve(root,'crates/loop-cli'),onlyFiles:true})) {
 const portable=path.replaceAll('\\','/');
 const bytes=await Bun.file(resolve(root,'crates/loop-cli',path)).bytes();
 artifacts[portable]={bytes:bytes.length,sha256:sha(bytes)};
}
// Neither filesystem enumeration nor locale should affect the committed inventory.
const byPath = <T>(entries: Record<string, T>) => Object.fromEntries(
  Object.keys(entries).sort().map(path => [path, entries[path]]),
);
await Bun.write(resolve(root,'crates/loop-cli/assets/inventory.json'),JSON.stringify({
  schemaVersion:1,evaluatorVersion:'0.1.0',bunVersion:Bun.version,
  artifacts:byPath(artifacts),sources:byPath(sources),
},null,2)+'\n');
console.log(JSON.stringify(artifacts,null,2));
