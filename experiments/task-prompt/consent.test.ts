// Installed-boundary proof. Use an isolated machine/user store, not the developer's.
import { test, expect } from 'bun:test';
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { lockFixture } from '../../tooling/host-config/lock-fixture';

test('remember is explicit, scoped to the exact host closure, and revocable', async () => {
  const stage = await mkdtemp(join(tmpdir(), 'loop approval '));
  const user = join(stage,'user');
  const root = join(stage,'workspace');
  const cli = resolve(process.env.LOOP_TEST_BINARY ?? `target/debug/loop${process.platform==='win32'?'.exe':''}`);
  const env = { ...process.env, LOOP_BUN:process.execPath, LOCALAPPDATA:user, HOME:user, COMPUTERNAME:'test-host-a' };
  delete env.CI;
  const invoke = async (args:string[],extra:Record<string,string>={}) => {
    const child = Bun.spawn([cli,...args], {env:{...env,...extra},cwd:stage,stdout:'pipe',stderr:'pipe'});
    const [exit,output,error]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
    return {exit,output,error};
  };
  const evaluate = (args:string[],extra:Record<string,string>={},workspace=root) => invoke(['inspect',workspace,'--evaluate-config','--config','loop.config.ts','--target','service',...args],extra);
  const reuse = ['--use-remembered'];
  const remember = ['--trust-local-config','--remember-here'];
  try {
    await mkdir(user);
    expect((await invoke(['create',root,'--kit','headless','--yes'])).exit).toBe(0);
    const names=['host','capabilities','workspace'];
    for(const name of names){
      const out=join(root,'node_modules','@loop-kit',name);
      await mkdir(out,{recursive:true});
      await cp(resolve('packages',name,'dist'),join(out,'dist'),{recursive:true});
      await cp(resolve('packages',name,'package.json'),join(out,'package.json'));
    }
    await lockFixture(root,names.map(name=>'@loop-kit/'+name));
    const manifest=join(root,'loop.package.json');
    const data=JSON.parse(await readFile(manifest,'utf8'));
    data.sourcePaths.push('dep.ts');
    await writeFile(manifest,JSON.stringify(data));
    const config=join(root,'loop.config.ts'),dep=join(root,'dep.ts');
    await writeFile(dep, 'export const value = 1;');
    const original=`import {value} from './dep.ts'; if (value!==1) throw Error('changed');\n`+await readFile(config,'utf8');
    await writeFile(config,original);
    expect((await evaluate(reuse)).exit).toBe(3);
    const first=await evaluate(remember);
    expect(first.error).toBe('');
    expect(first.exit).toBe(0);
    const record=await invoke(['trust','inspect','--root',root]);
    expect(JSON.parse(record.output).files['dep.ts']).toHaveLength(64);
    await writeFile(join(root,'unrelated.rs'),'// no effect');
    const same=await evaluate(reuse);
    expect(same.error).toBe('');
    expect(same.exit).toBe(0);
    expect((await evaluate(reuse,{CI:'true'})).exit).toBe(3);
    expect((await evaluate(reuse,{COMPUTERNAME:'test-host-b'})).error).toContain('machine changed');
    expect((await evaluate([...reuse,'--profile','other'])).error).toContain('profile changed');
    await writeFile(dep,"throw Error('unreviewed code ran')");
    expect((await evaluate(reuse)).error).toContain('input changed: dep.ts');
    await writeFile(dep,'export const value = 1;');
    const moved=join(stage,'moved');
    await rename(root,moved);
    expect((await evaluate(reuse,{},moved)).exit).toBe(3);
    await rename(moved,root);
    await rename(join(root,'src'),join(root,'linked'));
    await symlink(join(root,'linked'),join(root,'src'),'junction');
    expect((await evaluate(reuse)).exit).toBe(3);
    await rm(join(root,'src'),{recursive:true});
    await rename(join(root,'linked'),join(root,'src'));
    expect((await invoke(['trust','forget','--root',root])).exit).toBe(0);
    expect((await evaluate(reuse)).exit).toBe(3);
    await writeFile(config,`const name='./dep.ts'; await import(name);\n${original}`);
    expect((await evaluate(remember)).error).toContain('E_IMPORT_CLOSURE');
    expect((await evaluate(reuse)).exit).toBe(3);
  } finally { await rm(stage,{recursive:true,force:true}); }
},120000);
