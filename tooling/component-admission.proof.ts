import { componentWit, parse } from '@bytecodealliance/jco';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generate } from '@bytecodealliance/jco/component';
import { CompactSign, generateKeyPair } from 'jose';
import { admission, inspectDraft, type Distribution, type PublisherPolicy } from './component-admission';
import { canonical, sha } from './contract-release/schema';

const bytes: Uint8Array<ArrayBuffer> = await parse(`(component
  (import "read" (func $read (result u32)))
  (core func $lower (canon lower (func $read)))
  (core module $m
    (import "env" "read" (func $read (result i32)))
    (func (export "run") (result i32) call $read i32.const 2 i32.mul))
  (core instance $i (instantiate $m (with "env" (instance (export "read" (func $lower))))))
  (func (export "run") (result u32) (canon lift (core func $i "run"))))`);
const row = {
  release_id: 'a'.repeat(32), digest: sha(bytes).slice(7), org_slug: 'studio', project_slug: 'demo',
  visibility: 'private', name: 'double', version: '1.0.0', requested_capabilities: ['read'],
  wit_world: 'demo:math/double@1.0.0',
};
const contract = { release: sha('package demo:math@1.0.0; world double { import read: func() -> u32; export run: func() -> u32; }'), world: row.wit_world, profile: 'sync@1' };
const manifest = {
  row, tenant: 'north', publisher: 'author', contract, provenance: sha('build receipt'),
  witDigest: sha(await componentWit(bytes)), imports: ['read'],
};
const north = await generateKeyPair('EdDSA');
const south = await generateKeyPair('EdDSA');
async function sign(value: typeof manifest, keys = north) {
  return new CompactSign(new TextEncoder().encode(canonical(value)))
    .setProtectedHeader({ alg: 'EdDSA', typ: 'loop-component-v1' }).sign(keys.privateKey);
}
const proof = await sign(manifest);
const input = { row, proof, bytes };
const policy: PublisherPolicy = {
  tenant: 'north', publisher: 'author', releaseId: row.release_id, contract,
  key: north.publicKey, witDigest: manifest.witDigest, manifestDigest: sha(canonical(manifest)),
  status: () => ({ state: 'active', checkedAt: 100 }), now: () => 101,
};
function cache({ row, proof, bytes }: Distribution) {
  return JSON.stringify({ row, proof, wasmBase64: Buffer.from(bytes).toString('base64') });
}

test('Registry review and reopened offline cache need a live grant before execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loop-admission-'));
  try {
    let granted = false, reads = 0;
    const active = new Map<string, () => number>();
    const gate = admission(policy, () => granted);
    await assert.rejects(gate.registry({ components: [row, row] }, proof, bytes));
    await assert.rejects(gate.offline(cache(input).replace('{"row"', '{"row":{},"row"')), /DUPLICATE/);
    const online = await gate.registry({ components: [row] }, proof, bytes);
    assert.throws(online.forExecution, /E_GRANT/);
    const path = join(root, 'cache.json');
    await writeFile(path, cache(input));
    const offline = await admission(policy, () => granted).offline(await readFile(path, 'utf8'));
    assert.deepEqual(offline.manifestDigest, online.manifestDigest);
    assert.throws(offline.forExecution, /E_GRANT/);
    granted = true;
    const verified = offline.forExecution();
    assert.deepEqual(verified, online.forExecution());
    const { files } = await generate(verified, { name: 'guest', instantiation: { tag: 'async' } });
    for (const [name, data] of files) await writeFile(join(root, name === 'guest.js' ? 'guest.mjs' : name), data);
    const { instantiate } = await import(pathToFileURL(join(root, 'guest.mjs')).href);
    const instance = await instantiate(async (name: string) => WebAssembly.compile(
      new Uint8Array(await readFile(join(root, name)))), { read: { default: () => { reads++; return 21; } } });
    assert.deepEqual(reads, 0);
    assert.deepEqual(instance.run(), 42);
    assert.deepEqual(reads, 1);
    assert.equal(active.size, 0);
    active.set(online.releaseId, instance.run);
    assert.equal(active.get(online.releaseId)?.(), 42);
    active.clear();
    granted = false;
    assert.throws(offline.forExecution, /E_GRANT/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const route of ['registry', 'offline'] as const) {
  function check(item: Distribution, host = policy) {
    const gate = admission(host, () => true);
    return route === 'registry' ? gate.registry({ components: [item.row] }, item.proof, item.bytes) : gate.offline(cache(item));
  }

  test(route + ' refuses same-byte substitutions, drafts and tampering', async () => {
    assert.deepEqual(inspectDraft(bytes).kind, 'unsigned-local-draft');
    for (const patch of [
      { version: '2' }, { name: 'other' }, { org_slug: 'other' }, { project_slug: 'other' },
      { visibility: 'public' }, { requested_capabilities: [] }, { wit_world: 'other' },
      { forked_from_release_id: 'f'.repeat(32) },
    ]) await assert.rejects(check({ ...input, row: { ...row, ...patch } }), /E_METADATA/);
    await assert.rejects(check({ ...input, row: { ...row, release_id: 'b'.repeat(32) } }), /E_RELEASE/);
    await assert.rejects(check({ ...input, bytes: bytes.slice(1) }), /E_BYTES/);
    await assert.rejects(check({ ...input, proof: '' }));
    const [header, payload, signature] = proof.split('.');
    const changed = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
    await assert.rejects(check({ ...input, proof: [header, payload, changed].join('.') }), /signature verification failed/);
    await assert.rejects(check({ ...input, proof: await sign(manifest, south) }));
    await assert.rejects(check({ ...input, proof: await sign({ ...manifest, provenance: sha('other') }) }), /E_PIN/);
  });

  test(route + ' checks signed assertions against the host and actual Component', async () => {
    for (const [patch, reason] of [
      [{ publisher: 'unknown' }, 'E_PUBLISHER'], [{ tenant: 'south' }, 'E_PUBLISHER'],
      [{ contract: { ...contract, profile: 'async' } }, 'E_CONTRACT'],
      [{ contract: { ...contract, release: sha('v2') } }, 'E_CONTRACT'],
      [{ provenance: '' }, 'E_PROVENANCE'], [{ imports: [] }, 'E_IMPORTS'],
      [{ witDigest: sha('different') }, 'E_SURFACE'],
    ] as const) {
      const changed = { ...manifest, ...patch, imports: [...('imports' in patch ? patch.imports : manifest.imports)] };
      await assert.rejects(check({ ...input, proof: await sign(changed) },
        { ...policy, manifestDigest: sha(canonical(changed)) }), new RegExp(reason));
    }
  });

  test(route + ' isolates identical release IDs and bytes across tenant roots and withdrawal', async () => {
    const other = { ...manifest, tenant: 'south' };
    const sibling = { ...policy, tenant: 'south', key: south.publicKey, manifestDigest: sha(canonical(other)) };
    const copy = { ...input, proof: await sign(other, south) };
    await assert.rejects(check(input, sibling));
    await assert.rejects(check(copy));
    const host = {
      ...policy, state: 'active' as 'active' | 'withdrawn', clock: 100,
      status() { return { state: this.state, checkedAt: 100 }; },
      now() { return this.clock; },
    };
    await assert.rejects(check(input, { ...host, status: () => { throw Error('no status'); } }), /no status/);
    const mutable = bytes.slice();
    const pending = check({ ...input, bytes: mutable }, host);
    mutable.fill(0);
    const held = await pending;
    assert.deepEqual(held.forExecution(), bytes);
    held.forExecution().fill(0);
    assert.deepEqual(held.forExecution(), bytes);
    host.clock += 86_400_000;
    assert.throws(held.forExecution, /E_STALE/);
    await assert.rejects(check(input, host), /E_STALE/);
    host.clock = 99;
    await assert.rejects(check(input, host), /E_STALE/);
    host.clock = 101;
    host.state = 'withdrawn';
    assert.throws(held.forExecution, /E_WITHDRAWN/);
    await assert.rejects(check(input, host), /E_WITHDRAWN/);
    assert.deepEqual((await check(copy, sibling)).forExecution(), bytes);
  });
}
