import { componentWit } from '@bytecodealliance/jco';
import { generate } from '@bytecodealliance/jco/component';
import { compactVerify } from 'jose';
import { strictJson } from '../crates/loop-cli/host-tools/protocol';
import { catalog } from '../site/workbench/registry';
import { canonical, requireThat, sha, utf8, type ReleasePin } from './contract-release/schema';

export interface PublisherPolicy {
  tenant: string;
  publisher: string;
  key: CryptoKey;
  releaseId: string;
  manifestDigest: string;
  contract: ReleasePin;
  witDigest: string;
  // Trusted host state, refreshed independently of the publisher and cache.
  status(): { state: 'active' | 'withdrawn'; checkedAt: number };
  now(): number;
}

export interface Distribution {
  row: unknown;
  proof: string;
  bytes: Uint8Array;
}

const windowMs = 24 * 60 * 60 * 1000;
const digest = /^sha256:[0-9a-f]{64}$/;

function current(policy: PublisherPolicy) {
  const { state, checkedAt } = policy.status();
  requireThat(state === 'active', 'E_WITHDRAWN');
  const now = policy.now();
  requireThat(Number.isSafeInteger(now) && Number.isSafeInteger(checkedAt) &&
    checkedAt <= now && now - checkedAt < windowMs, 'E_STALE');
}

export function inspectDraft(bytes: Uint8Array) {
  return { kind: 'unsigned-local-draft', digest: sha(bytes) } as const;
}

/** The host chooses a single immutable policy for the selected tenant and release.
 * No guest bytes are returned by inspection. A host grant is checked at handoff. */
export function admission(host: PublisherPolicy, grant: () => boolean) {
  // Snapshot pins, while preserving the live receiver for time and withdrawal.
  const policy: PublisherPolicy = {
    tenant: host.tenant, publisher: host.publisher, key: host.key,
    releaseId: host.releaseId, manifestDigest: host.manifestDigest,
    contract: { ...host.contract }, witDigest: host.witDigest,
    status: () => host.status(), now: () => host.now(),
  };

  async function verify(input: Distribution) {
    const { proof } = input;
    requireThat(typeof proof === 'string' && proof.length <= 128 * 1024, 'E_PROOF');
    requireThat(input.bytes instanceof Uint8Array && input.bytes.length > 0 &&
      input.bytes.length <= 1024 * 1024, 'E_SIZE');
    const bytes = new Uint8Array(input.bytes);
    const row = canonical(input.row);
    const [selected] = catalog({ components: [strictJson(row)] });
    requireThat(!selected.reviewBlocked && selected.id === policy.releaseId, 'E_RELEASE');
    requireThat(sha(bytes) === 'sha256:' + selected.sha256, 'E_BYTES');
    const { payload, protectedHeader } = await compactVerify(proof, policy.key, { algorithms: ['EdDSA'] });
    requireThat(protectedHeader.typ === 'loop-component-v1' && policy.key.algorithm.name === 'Ed25519', 'E_PROOF');
    requireThat(sha(payload) === policy.manifestDigest, 'E_PIN');
    const manifest = strictJson(utf8(payload));
    requireThat(manifest.tenant === policy.tenant && manifest.publisher === policy.publisher &&
      policy.tenant && policy.publisher, 'E_PUBLISHER');
    requireThat(canonical(manifest.row) === row, 'E_METADATA');
    const { release, world, profile } = policy.contract;
    requireThat(digest.test(release) && profile && selected.witWorld === world &&
      canonical(manifest.contract) === canonical(policy.contract), 'E_CONTRACT');
    requireThat(typeof manifest.provenance === 'string' && digest.test(manifest.provenance), 'E_PROVENANCE');
    const wit = await componentWit(bytes);
    requireThat(sha(wit) === policy.witDigest && manifest.witDigest === policy.witDigest, 'E_SURFACE');
    const generated = await generate(bytes, { name: 'inspect', instantiation: { tag: 'async' } });
    requireThat(canonical(generated.imports) === canonical(manifest.imports), 'E_IMPORTS');
    current(policy);
    return {
      kind: 'verified' as const, tenant: policy.tenant, publisher: policy.publisher,
      releaseId: selected.id, manifestDigest: policy.manifestDigest,
      forExecution() {
        requireThat(grant() === true, 'E_GRANT');
        current(policy);
        return bytes.slice();
      },
    };
  }

  // Select from the same catalog response as the Marketplace. Reject duplicate
  // IDs before taking the raw row, including fields the UI does not display.
  async function registry(response: { components: unknown[] }, proof: string, bytes: Uint8Array) {
    const index = catalog(response).findIndex(item => item.id === policy.releaseId);
    requireThat(index >= 0, 'E_RELEASE');
    return verify({ row: response.components[index], proof, bytes });
  }

  // The caller supplies a bounded cache record. Never deserialize a trust root,
  // freshness timestamp, grant or previous success from it.
  async function offline(record: string) {
    requireThat(record.length <= 2 * 1024 * 1024, 'E_SIZE');
    const { row, proof, wasmBase64 } = strictJson(record);
    requireThat(typeof wasmBase64 === 'string', 'E_BYTES');
    const bytes = Buffer.from(wasmBase64, 'base64');
    requireThat(bytes.toString('base64') === wasmBase64, 'E_BYTES');
    return verify({ row, proof, bytes });
  }

  return { registry, offline };
}
