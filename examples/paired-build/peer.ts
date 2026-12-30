import { client, identity } from '../../tooling/cloud-auth/node-relay';
import { artifactDigest, encode, endpoint, inspection, offer, submission, type Route } from './profile';

export async function verify(encoded: string) {
  if (typeof encoded !== 'string' || encoded.length !== 52) throw Error('Invalid output');
  const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const digest = Array.from(hash, n => n.toString(16).padStart(2, '0')).join('');
  if (digest !== artifactDigest) throw Error('Artifact mismatch');
  const { instance } = await WebAssembly.instantiate(bytes);
  const answer = (instance.exports.answer as () => number)();
  if (answer !== 42) throw Error('Invocation failed');
  return { digest, answer, bytes: bytes.length };
}

export async function peer(route: Route, exchange?: (wire: string) => Promise<string>) {
  const local = await identity();
  return {
    pin: encode(local.id),
    async connect(ownerPin: string) {
      const send = await client(local, endpoint(ownerPin), exchange);
      // Authenticate the intended recipient and profile before disclosing source.
      if (await send(offer(route)) !== offer(route)) throw Error('Offer denied');
      return {
        async submit(): Promise<string> {
          const id = await send(submission(route));
          inspection(id);
          return id;
        },
        async inspect(id: string) {
          const receipt = JSON.parse(await send(inspection(id)));
          if (receipt.id !== id || receipt.offer !== offer(route)) throw Error('Wrong run');
          const status: string = receipt.status;
          const usage: number = receipt.usage;
          if (status === 'succeeded' && usage === 1) {
            return { status, usage, ...await verify(receipt.output) };
          }
          if (usage !== 0 || !['queued', 'running', 'cancelled', 'failed'].includes(status)) {
            throw Error('Invalid receipt');
          }
          return { status, usage };
        },
      };
    },
  };
}
