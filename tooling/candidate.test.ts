import { test,expect } from 'bun:test';
import { mkdtemp,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { checkBundle, identity, explain } from './candidate.js';
const digest=(text:string)=>'sha256:'+createHash('sha256').update(text).digest('hex');
const revision='a'.repeat(40);
const input={base:'c'.repeat(40),packageOrder:['sdk'],revision,version:'1.0.0',channels:{npm:{sdk:digest('package')},host:{host:digest('crate')},windows:{'loop-windows-x64.zip':digest('zip'),'release-notes.md':digest('notes')}}};
const plan=identity(input);
const observed={plan,revision,name:'sdk',digest:digest('package'),result:'public-verified' as const,observed:100,expires:300,url:'https://example.invalid/verification'};

test('plan identity binds channel, package and revision; partial observations never grant promotion',()=>{
  expect(identity({...input,revision:'b'.repeat(40)})).not.toBe(plan);
  expect(identity({...input,packageOrder:['other'],channels:{...input.channels,npm:{other:digest('package')}}})).not.toBe(plan);
  expect(()=>explain({...input,base:'d'.repeat(40)},[observed],200)).toThrow('E_STALE_EVIDENCE');
  const pair={...input,packageOrder:['sdk','ui'],channels:{...input.channels,npm:{...input.channels.npm,ui:digest('ui')}}};
  expect(()=>explain({...pair,packageOrder:['ui','sdk']},[{...observed,plan:identity(pair)}],200)).toThrow('E_STALE_EVIDENCE');
  expect(()=>identity({...pair,packageOrder:['sdk','sdk']})).toThrow('E_PACKAGE_ORDER');
  expect(explain(input,[],200).windowsRequires).toEqual(['sdk','host']);
  expect(explain(input,[observed],200).windowsRequires).toEqual(['host']);
  expect(explain(input,[observed],300).windowsRequires).toEqual(['sdk','host']);
  for(const change of [{revision:'b'.repeat(40)},{plan:digest('wrong')},{digest:digest('other')}]) {
    expect(()=>explain(input,[{...observed,...change}],200)).toThrow('E_STALE_EVIDENCE');
  }
  expect(()=>explain(input,[observed,observed],200)).toThrow('E_OBSERVATION');
  for (const url of ['https://','http://example.invalid','https://name:pass@example.invalid']) {
    expect(()=>explain(input,[{...observed,url}],200)).toThrow('E_OBSERVATION');
  }
  expect(explain(input,[{...observed,result:'qualified'}],200).next).toContain('review required');
});

test('propagation lag after an unknown write requires public readback',()=>{
  const uncertain={...observed,result:'uncertain' as const};
  const absent={...observed,result:'absent' as const,observed:101};
  expect(explain(input,[uncertain,absent],200).next).toContain('never repeat');
  expect(explain(input,[uncertain,absent,{...observed,observed:102}],200).windowsRequires).toEqual(['host']);
});

test('staged Windows directory must match both reviewed file digests',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'loop-qualified-'));
  const zip=join(dir,'loop-windows-x64.zip'),notes=join(dir,'release-notes.md');
  await writeFile(zip,'zip');await writeFile(notes,'notes');
  await checkBundle(input,dir);
  await writeFile(notes,'tampered');
  await expect(checkBundle(input,dir)).rejects.toThrow('E_WINDOWS_BYTES');
  await writeFile(notes,'notes');await writeFile(zip,'repacked');
  await expect(checkBundle(input,dir)).rejects.toThrow('E_WINDOWS_BYTES');
});
