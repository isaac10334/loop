/** Replay from a reviewed lock digest and prepared directory only. No Git, registry or provider lookup. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  createBuildRecipe, createPinnedBuildProvider, createSourceSnapshot, verifyBuildRecipe,
  verifySourceSnapshot, type BuildRecipe, type Digest, type SourceSnapshot,
} from '@loop-kit/workspace';
import {
  checkWorld, material, platform, providerWit, resultWit, scratch, sha, stageProvider,
  text, tool, verifyOci, world, type OciBytes,
} from './material.js';

export interface Pins {
  member: string;
  git: { repository: string; commit: string; path: string };
  oci: { repository: string; digest: Digest; world: string };
}
interface Lock {
  format: 'loop-inputs-proof-v1';
  pins: Pins;
  source: SourceSnapshot;
  recipe: BuildRecipe;
}

// This one approved recipe consumes two WAT operands and requires a versioned Component interface.
const template = `(component
  (import "loop:inputs/offset@1.0.0" (instance $a (export "value" (func (result u32)))))
  (core func $v (canon lower (func $a "value")))
  (core module $m (import "lib" "value" (func $value (result i32)))
    (func (export "score") (result i32) call $value {member} i32.add {tracked} i32.add))
  (core instance $i (instantiate $m (with "lib" (instance (export "value" (func $v))))))
  (func (export "score") (result u32) (canon lift (core func $i "score"))))`;

export async function makeLock(pins: Pins, member: string, tracked: string, oci: OciBytes, wasm: string): Promise<Lock> {
  const { config, layer } = verifyOci(oci, pins.oci.digest);
  if (![member, tracked].every(value => /^i32\.const [0-9]{1,9}$/.test(value.trim()))) throw new Error('Expected WAT constant');
  if (!/^[a-f0-9]{40}$/.test(pins.git.commit) || pins.oci.world !== world) throw new Error('Invalid provenance');
  const source = await createSourceSnapshot({ 'member.wat': member, 'tracked.wat': tracked }, [
    { repository: 'workspace', assetId: pins.member, revision: sha(member) },
    { repository: pins.git.repository, assetId: pins.git.path, revision: sha(JSON.stringify([pins.git.commit, tracked])) },
    { repository: pins.oci.repository, assetId: world, revision: pins.oci.digest },
    { repository: pins.oci.repository, assetId: 'config', revision: config.digest },
    { repository: pins.oci.repository, assetId: 'layer', revision: layer.digest },
  ]);
  const toolchain = sha(JSON.stringify({ wasmTools: sha(await readFile(wasm)), template, platform, providerWit, resultWit }));
  const recipe = await createBuildRecipe({ toolchain, task: 'compose-score', outputs: ['component.wasm'] });
  return { format: 'loop-inputs-proof-v1', pins, source, recipe };
}

export async function readLock(root: string, expected: string) {
  const bytes = await material(root, 'lock.json');
  if (sha(bytes) !== expected) throw new Error('Lock digest mismatch');
  const lock: Lock = JSON.parse(text(bytes));
  if (lock.format !== 'loop-inputs-proof-v1') throw new Error('Unsupported lock');
  return { pins: lock.pins, source: await verifySourceSnapshot(lock.source), recipe: await verifyBuildRecipe(lock.recipe) };
}

/** The caller supplies a fresh destination, trusted compiler and a pin obtained separately from the bytes. */
export async function buildOffline(root: string, expected: string, output: string, wasm: string) {
  const { pins, source, recipe } = await readLock(root, expected);
  const oci = { manifest: await material(root, 'manifest.json'), config: await material(root, 'config.json'),
    layer: await material(root, 'provider.wasm') };
  const verified = await makeLock(pins, source.files['member.wat']!, source.files['tracked.wat']!, oci, wasm);
  if (verified.source.digest !== source.digest || verified.recipe.digest !== recipe.digest) throw new Error('Input or toolchain mismatch');
  return scratch(dirname(resolve(output)), async dir => {
    const provider = createPinnedBuildProvider({
      async resolveRecipe() { return recipe; },
      async execute(request, snapshot, plan) {
        await stageProvider(dir, wasm, oci.layer);
        const wat = template.replace('{member}', snapshot.files['member.wat']!).replace('{tracked}', snapshot.files['tracked.wat']!);
        await writeFile(join(dir, 'root.wat'), wat);
        tool(dir, wasm, ['parse', 'root.wat', '-o', 'root.wasm']);
        tool(dir, wasm, ['compose', '--no-imports', 'root.wasm', '-d', 'provider.wasm', '-o', 'component.wasm']);
        checkWorld(dir, wasm, 'component.wasm', resultWit);
        return { ...request, toolchain: plan.toolchain, outputs: { 'component.wasm': sha(await material(dir, 'component.wasm')) } };
      },
    });
    const built = await provider.build({ source: source.digest, recipe: recipe.digest, targetProfile: platform,
      idempotencyKey: expected }, source);
    const receipt = { ...built, lock: expected, pins, providerWit, resultWit };
    const artifact = await material(dir, 'component.wasm');
    if (sha(artifact) !== receipt.outputs['component.wasm']) throw new Error('Artifact mismatch');
    await mkdir(output);
    await writeFile(join(output, 'component.wasm'), artifact, { flag: 'wx' });
    await writeFile(join(output, 'receipt.json'), JSON.stringify(receipt), { flag: 'wx' });
    return receipt;
  });
}

if (import.meta.main) {
  const [root, lock, output] = Bun.argv.slice(2);
  const wasm = Bun.which('wasm-tools');
  if (!root || !lock || !output || !wasm) throw new Error('Expected <prepared> <lock-digest> <new-output-dir> and wasm-tools');
  console.log(JSON.stringify(await buildOffline(root, lock, output, wasm)));
}
