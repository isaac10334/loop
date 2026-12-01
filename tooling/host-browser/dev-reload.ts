/** Opt-in owning-document lifecycle acceptance against an explicitly selected CLI. */
import {mkdir,cp,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {lockFixture} from '../host-config/lock-fixture';
const selected=process.env.LOOP_KIT_TEST_BINARY;if(!selected)throw Error('Set LOOP_KIT_TEST_BINARY to the explicitly built CLI');
const output=process.env.LOOP_KIT_TEST_OUTPUT?resolve(process.env.LOOP_KIT_TEST_OUTPUT):resolve('target/host-browser-dev-reload',crypto.randomUUID());await mkdir(output,{recursive:true});
const binary=resolve(output,process.platform==='win32'?'loop.exe':'loop');await cp(resolve(selected),binary);
const owners:ReturnType<typeof Bun.spawn>[]=[],fixtures=[];
try{
 for(const name of ['happy','lost','failure','reserved-stop','boot-stop']){
  const root=resolve(output,name);await mkdir(root);
  const packages=['capabilities','host','workspace','ui','host-browser','renderer-dom'];
  for(const name of packages){const dest=resolve(root,'node_modules/@loop-kit',name);await mkdir(dest,{recursive:true});await cp(resolve('packages',name,'dist'),resolve(dest,'dist'),{recursive:true});await cp(resolve('packages',name,'package.json'),resolve(dest,'package.json'));}
  await writeFile(resolve(root,'package.json'),JSON.stringify({type:'module',dependencies:Object.fromEntries(packages.map(name=>['@loop-kit/'+name,'0.1.0']))}));await lockFixture(root,packages.map(name=>'@loop-kit/'+name));
  await writeFile(resolve(root,'loop.package.json'),JSON.stringify({version:1,id:'test:browser-reload',sourcePaths:['app.ts','loop.config.ts']}));
  await writeFile(resolve(root,'loop.config.ts'),`import {defineConfig} from '@loop-kit/host';import {browser} from '@loop-kit/host-browser';import {semanticDom} from '@loop-kit/renderer-dom';export default defineConfig({schemaVersion:1,source:{manifest:'./loop.package.json'},targets:[{id:'web',kit:browser(),application:{specifier:'./app.ts',export:'start'},plugins:[semanticDom({key:'dom',root:'#app'})]}]});`);
  await writeFile(resolve(root,'app.ts'),`export function start({scope}){const state=globalThis.__lifecycle??={starts:0,cleanups:0,pending:0,hold:false,reject:false,events:[]};if(state.pending)throw Error('Activation overlapped cleanup');state.starts++;state.events.push('start:'+state.starts);document.querySelector('#app').textContent='version-one';scope.defer(async()=>{state.pending++;state.events.push('cleanup-start:'+state.starts);while(state.hold)await new Promise(r=>setTimeout(r,20));if(state.reject)throw Error('controlled cleanup failure');state.pending--;state.cleanups++;state.events.push('cleanup-end:'+state.cleanups);document.querySelector('#app').textContent='';});}`);
  const log=Bun.file(resolve(root,'owner.log'));
  const owner=Bun.spawn([binary,'dev',root,'--config','loop.config.ts','--target','web','--instance',name,'--trust-local-config','--json'],{stdin:'ignore',stdout:'ignore',stderr:log});owners.push(owner);
  const reservation=resolve(root,'.loop/instances/web',name,'active.lock');let record:any,recordPath='';const deadline=Date.now()+30000;
  while(Date.now()<deadline){if(await Bun.file(reservation).exists()){const epoch=(await Bun.file(reservation).text()).trim();recordPath=resolve(root,'.loop/instances/web',name,epoch,'launch.json');if(await Bun.file(recordPath).exists()){record=await Bun.file(recordPath).json();if(record.state==='awaiting-browser')break;}}await Bun.sleep(25);}
  if(record?.state!=='awaiting-browser')throw Error('CLI did not launch '+name+'; inspect '+root);
  fixtures.push({name,root,endpoint:record.endpoint,recordPath,reservation,stop:resolve(record.path,'stop.request')});
 }
 await writeFile(resolve(output,'fixtures.json'),JSON.stringify(fixtures));
 const driver=Bun.spawn(['node',resolve('tooling/host-browser/dev-reload.mjs'),output],{stdin:'ignore',stdout:'inherit',stderr:'inherit'});if(await driver.exited)throw Error('Chrome lifecycle acceptance failed; inspect '+output);
 console.log('Browser lifecycle receipt: '+resolve(output,'receipt.json'));
}finally{
 for(const fixture of fixtures)await writeFile(fixture.stop,'stop\n').catch(()=>{});
 for(const owner of owners){const result=await Promise.race([owner.exited,Bun.sleep(10000).then(()=>undefined)]);if(result===undefined){owner.kill();await owner.exited;}}
 console.log('Artifacts: '+output);
}
