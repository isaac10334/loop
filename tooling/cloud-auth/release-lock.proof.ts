import assert from 'node:assert/strict';
import { parse } from '@bytecodealliance/jco';
import { generateKeyPair } from 'jose';
import type { PublisherPolicy } from '../component-admission';
import { sha } from '../contract-release/schema';
import { privateReleasePin, resolvePrivateRelease, signPrivateRelease, verifyPrivateRelease } from './release-lock';

const bytes = await parse('(component (import "read" (func (result u32))))');
const digest = sha(bytes).slice(7);
const release = {
  releaseId: 'a'.repeat(32), digest, name: 'fork', version: '1.0.0', world: 'demo:read/api@1.0.0',
  capabilities: ['read'], parent: { releaseId: 'b'.repeat(32), digest },
};
const input = {
  registryOrgId: 'org_' + '1'.repeat(16), registryProjectId: 'prj_' + '2'.repeat(16),
  release, wasmBase64: Buffer.from(bytes).toString('base64'),
};
const { privateKey, publicKey } = await generateKeyPair('EdDSA');
const contract = { release: sha('contract'), world: release.world, profile: 'sync@1' };
const signer = { tenant: 'north', publisher: 'author', contract, provenance: sha('build receipt'), key: privateKey };
const { lock, manifestDigest, witDigest } = await signPrivateRelease(input, signer);
const policy: PublisherPolicy = {
  tenant: signer.tenant, publisher: signer.publisher, key: publicKey, contract, releaseId: release.releaseId,
  manifestDigest, witDigest, status: () => ({ state: 'active', checkedAt: 100 }), now: () => 101,
};
const restored = JSON.parse(JSON.stringify({ input, lock }));
const pin = privateReleasePin(restored.lock, manifestDigest);
assert.deepEqual(pin, { releaseId: release.releaseId, digest });
assert.deepEqual(await resolvePrivateRelease(restored.lock, policy, async exact => {
  assert.deepEqual(exact, pin);
  return restored.input;
}), {
  kind: 'verified', tenant: signer.tenant, publisher: signer.publisher, ...pin, manifestDigest, provenance: signer.provenance,
});
await assert.rejects(resolvePrivateRelease(lock, { ...policy, releaseId: release.parent.releaseId },
  async () => assert.fail('unexpected fetch')), /E_RELEASE/);
await assert.rejects(resolvePrivateRelease(lock, policy, async () => { throw Error('denied'); }), /denied/);

for (const patch of [
  { name: 'other' }, { version: '1.0.1' }, { world: 'other' }, { capabilities: [] }, { visibility: 'public' },
  { releaseId: release.parent.releaseId }, { parent: undefined }, { parent: { ...release.parent, digest: 'f'.repeat(64) } },
  { parent: { ...release.parent, releaseId: 'c'.repeat(32) } },
]) await assert.rejects(verifyPrivateRelease({ ...input, release: { ...release, ...patch } }, lock, policy), /E_METADATA|E_RELEASE/);
for (const patch of [
  { registryOrgId: 'org_' + '3'.repeat(16) }, { registryProjectId: 'prj_' + '4'.repeat(16) },
  { wasmBase64: 'AQ==' }, { wasmBase64: input.wasmBase64 + '=' },
]) await assert.rejects(verifyPrivateRelease({ ...input, ...patch }, lock, policy), /E_METADATA|E_BYTES/);
for (const patch of [
  { tenant: 'south' }, { publisher: 'other' }, { key: (await generateKeyPair('EdDSA')).publicKey },
  { contract: { ...contract, profile: 'other' } }, { witDigest: sha('other') }, { now: () => 86_400_100 },
  { status: () => ({ state: 'withdrawn' as const, checkedAt: 100 }) },
]) await assert.rejects(verifyPrivateRelease(input, lock, { ...policy, ...patch }));
const other = await signPrivateRelease(input, { ...signer, provenance: sha('another receipt') });
assert.throws(() => privateReleasePin(other.lock, manifestDigest), /E_PIN/);
await assert.rejects(verifyPrivateRelease(input, other.lock, policy), /E_PIN/);
const [header, payload, signature] = lock.split('.');
const altered = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
await assert.rejects(verifyPrivateRelease(input, [header, payload, altered].join('.'), policy), /signature verification failed/);
await assert.rejects(verifyPrivateRelease(input, lock + '=', policy), /E_PROOF/);
await assert.rejects(signPrivateRelease({ ...input, wasmBase64: 'AQ==' }, signer), /E_BYTES/);
await assert.rejects(signPrivateRelease(input, { ...signer, provenance: '' }), /E_PROVENANCE/);
