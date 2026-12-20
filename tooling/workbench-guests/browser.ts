/** Browser-only adapter: every successful open owns an independent worker.
 * One call at a time; dispose the old session or abort its signal on replacement.
 * Post-lift limits only. Use trusted local fixtures, not arbitrary guest code. */
import { createPureByteComponentSession } from '@loop-kit/component-polyengine';
import { decodeResult, encodeRequest, type GuestArtifact, type InterpretRequest } from './contract.js';
export type { GuestArtifact, InterpretRequest, InterpretResult } from './contract.js';

const decode = (base64: string) => Uint8Array.from(atob(base64), c => c.charCodeAt(0));

export async function openGuest(artifact: GuestArtifact, workerUrl: URL, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const session = await createPureByteComponentSession({
    workerUrl, signal, exports: ['invokeV1'], componentBytes: decode(artifact.bytesBase64),
    artifact: { sha256: artifact.sha256, translationSha256: artifact.translationSha256, worldDigest: artifact.worldDigest },
    translation: { plan: artifact.plan, adapters: new Map(artifact.adapters.map(([name, bytes]) => [name, decode(bytes)])) },
  });
  return {
    async interpret(request: InterpretRequest) {
      const output = await session.call('invokeV1', new TextEncoder().encode(encodeRequest(request)));
      return decodeResult(output);
    },
    inspect: session.inspect,
    dispose: session.dispose,
  };
}
