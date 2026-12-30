import { componentWit } from '@bytecodealliance/jco';
import { generate } from '@bytecodealliance/jco/component';
import { CompactSign, base64url } from 'jose';
import { strictJson } from '../../crates/loop-cli/host-tools/protocol';
import { catalog } from '../../site/workbench/registry';
import { admission, type PublisherPolicy } from '../component-admission';
import { canonical, requireThat, sha, utf8 } from '../contract-release/schema';
import type { PrivateRelease, ReleasePin } from './contracts';
import { intent, maxComponentBytes } from './private-registry';

/** Exact private fetch response. The host supplies policy independently of this record and its lock. */
export interface PrivateFetch {
  registryOrgId: string;
  registryProjectId: string;
  release: PrivateRelease;
  wasmBase64: string;
}

type Signer = Pick<PublisherPolicy, 'tenant' | 'publisher' | 'contract' | 'key'> & { provenance: string };

function distribution({ registryOrgId, registryProjectId, release, wasmBase64 }: PrivateFetch) {
  const { releaseId, digest, name, version, world, parent, capabilities } = release;
  requireThat(typeof registryOrgId === 'string' && /^org_[a-f0-9]{16}$/.test(registryOrgId) &&
    typeof registryProjectId === 'string' && /^prj_[a-f0-9]{16}$/.test(registryProjectId), 'E_DESTINATION');
  requireThat(Object.keys(release).every(k => ['releaseId', 'digest', 'name', 'version', 'world', 'parent', 'capabilities'].includes(k)) &&
    intent({ action: 'publish', name, version, world, digest, ...(parent === undefined ? {} : { parent }) }) &&
    intent({ action: 'fetch', releaseId, digest }), 'E_RELEASE');
  requireThat(typeof wasmBase64 === 'string' && wasmBase64.length <= Math.ceil(maxComponentBytes / 3) * 4, 'E_SIZE');
  const bytes = Buffer.from(wasmBase64, 'base64');
  requireThat(bytes.length && bytes.length <= maxComponentBytes && bytes.toString('base64') === wasmBase64 &&
    sha(bytes) === 'sha256:' + digest, 'E_BYTES');
  // The desk exposes stable IDs only. Use them as catalog labels too, so a rename cannot change a lock.
  requireThat(Array.isArray(capabilities) && capabilities.length <= 64, 'E_METADATA');
  const row = {
    org_id: registryOrgId, project_id: registryProjectId, org_slug: registryOrgId, project_slug: registryProjectId,
    visibility: 'private', release_id: releaseId, digest, name, version, wit_world: world,
    requested_capabilities: [...capabilities],
    ...(parent && { forked_from_release_id: parent.releaseId, forked_from_digest: parent.digest }),
  };
  requireThat(!catalog({ components: [row] })[0].reviewBlocked, 'E_METADATA');
  return { row, bytes };
}

/** Node publisher operation after reviewing the fetch. Keep the private key outside the desk and the lock.
 * Export the compact JWS beside the release. Deliver its immutable manifest pin over a trusted channel. */
export async function signPrivateRelease(input: PrivateFetch, signer: Signer) {
  const { row, bytes } = distribution(input);
  const { tenant, publisher, key, provenance } = signer;
  const contract = { ...signer.contract };
  requireThat(key.type === 'private' && key.algorithm.name === 'Ed25519' && tenant && publisher, 'E_PUBLISHER');
  requireThat(typeof provenance === 'string' && /^sha256:[a-f0-9]{64}$/.test(provenance), 'E_PROVENANCE');
  requireThat(contract.world === row.wit_world && contract.profile && /^sha256:[a-f0-9]{64}$/.test(contract.release), 'E_CONTRACT');
  const witDigest = sha(await componentWit(bytes));
  const { imports } = await generate(bytes, { name: 'inspect', instantiation: { tag: 'async' } });
  const payload = canonical({ row, tenant, publisher, provenance, contract, witDigest, imports });
  const lock = await new CompactSign(new TextEncoder().encode(payload))
    .setProtectedHeader({ alg: 'EdDSA', typ: 'loop-component-v1' }).sign(key);
  requireThat(lock.length <= 128 * 1024, 'E_SIZE');
  return { lock, manifestDigest: sha(payload), witDigest };
}

function manifest(lock: string, manifestDigest: string) {
  requireThat(typeof lock === 'string' && lock.length <= 128 * 1024, 'E_SIZE');
  const parts = lock.split('.');
  requireThat(parts.length === 3 && parts.every(part => /^[A-Za-z0-9_-]+$/.test(part) &&
    base64url.encode(base64url.decode(part)) === part), 'E_PROOF');
  const payload = base64url.decode(parts[1]);
  requireThat(sha(payload) === manifestDigest, 'E_PIN');
  return strictJson(utf8(payload));
}

/** Select only an exact fetch within the host's existing binding. This checks the independent pin,
 * never grants access and does not establish signature validity or current release status. */
export function privateReleasePin(lock: string, manifestDigest: string): ReleasePin {
  const { row } = manifest(lock, manifestDigest);
  const { release_id: releaseId, digest } = row;
  requireThat(intent({ action: 'fetch', releaseId, digest }), 'E_RELEASE');
  return { releaseId, digest };
}

/** Verify a newly fetched or restored record under the same host policy. No execution handle escapes. */
export async function verifyPrivateRelease(input: PrivateFetch, lock: string, policy: PublisherPolicy) {
  const { row, bytes } = distribution(input);
  const { provenance } = manifest(lock, policy.manifestDigest);
  const verified = await admission(policy, () => false).registry({ components: [row] }, lock, bytes);
  const { kind, tenant, publisher, releaseId, manifestDigest } = verified;
  return { kind, tenant, publisher, releaseId, manifestDigest, digest: row.digest, provenance: provenance as string };
}

/** Resolve through the host's authorized fetch. A lock cannot select a server or supply a credential. */
export async function resolvePrivateRelease(lock: string, policy: PublisherPolicy, fetchPin: (pin: ReleasePin) => Promise<PrivateFetch>) {
  const { tenant, publisher, key, releaseId, manifestDigest, contract, witDigest } = policy;
  const pinned = { tenant, publisher, key, releaseId, manifestDigest, contract: { ...contract }, witDigest,
    status: () => policy.status(), now: () => policy.now() };
  const pin = privateReleasePin(lock, manifestDigest);
  requireThat(pin.releaseId === releaseId, 'E_RELEASE');
  return verifyPrivateRelease(await fetchPin(pin), lock, pinned);
}
