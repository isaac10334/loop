import { test, expect } from 'bun:test';
import { mkdtemp, mkdir, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { capture, checkSubset, hash, projectManifest } from './projection.js';
import { checkStore, openSession } from './session.js';

test('a revert checks an existing CAS entry, not just its path',async()=>{
  const store=await mkdtemp(join(tmpdir(),'loop-store-'));
  const pin=hash('original'), path=join(store,'blobs',pin.slice(7));
  await mkdir(join(store,'blobs'));
  await checkStore(store,{file:pin});
  await writeFile(path,'original');
  await checkStore(store,{file:pin});
  await writeFile(path,'tampered');
  await expect(checkStore(store,{file:pin})).rejects.toThrow('E_TRUTH_BLOB_TAMPERED');
});

test('a partial member inherits package metadata but never unpins versions or registry bytes',()=>{
  const manifest='[workspace]\nmembers = ["crates/loop-core", "crates/absent"]\n[workspace.package]\nedition = "2024"\n';
  expect(projectManifest(manifest)).toBe(manifest.replace(', "crates/absent"',''));
  expect(()=>projectManifest(manifest.replace('loop-core','other'))).toThrow('E_MEMBER');
  const pin='[[package]]\nname="guest"\nversion="1.0.0"\nsource="registry"\nchecksum="abc"\n';
  checkSubset(pin+'[[package]]\nname="other"\nversion="1"',pin);
  for(const value of ['abc','registry','1.0.0']) expect(()=>checkSubset(pin,pin.replace(value,'different'))).toThrow('E_NEW_DEPENDENCY');
});

test('snapshot detects test discovery and transitive edits, and rejects linked directories', async()=>{
  const root=await mkdtemp(join(tmpdir(),'loop-view-'));
  const core=join(root,'crates/loop-core/src');
  await mkdir(core,{recursive:true});
  const workspace=join(root,'packages/workspace');
  await mkdir(workspace,{recursive:true});
  for (const name of ['Cargo.lock','Cargo.toml','package.json']) await writeFile(join(root,name),'original');
  const helper=join(core,'helper.rs');
  await writeFile(helper,'// v1');
  const before=await capture(root);
  await writeFile(helper,'// v2');
  const edited=await capture(root);
  expect(edited.digest).not.toBe(before.digest);
  await writeFile(join(workspace,'fresh.test.ts'),'throw Error("control")');
  const added=await capture(root);
  expect(added.digest).not.toBe(edited.digest);
  expect(edited.inventory['packages/workspace/fresh.test.ts']).toBeUndefined();
  await symlink(core,join(workspace,'alias'),'junction');
  await expect(capture(root)).rejects.toThrow('E_INPUT_ALIAS');
});

test('a substituted launcher is refused before executing or touching a workspace',async()=>{
  const bad={runner:process.execPath,planner:'',manifest:'',cargo:'',scratch:'',view:'',store:'',cache:'',legacy:true,
    expected:{runner:'invalid',planner:'',manifest:'',cargo:''}};
  await expect(openSession(bad)).rejects.toThrow('E_TOOL_CHANGED: runner');
});
