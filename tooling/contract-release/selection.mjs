/** Selection only. Callers must first resolve and validate both releases.
 * An adapter review belongs to one direction, pair of complete pins and code
 * digest. It never grants a resource or permits loading some other plugin. */
import { createHash } from 'node:crypto';

function tuple(pin) {
  if (!pin || typeof pin.world !== 'string' || !pin.world || typeof pin.profile !== 'string' || !pin.profile ||
      typeof pin.release !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(pin.release)) throw Error('E_CONTRACT_PIN');
  return [pin.world, pin.profile, pin.release];
}

export function adapterReview(wanted, offered, digest) {
  if (typeof digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw Error('E_CONTRACT_ADAPTER');
  const input = ['loop-contract-adapter-v1', tuple(wanted), tuple(offered), digest];
  return 'sha256:' + createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export function selectBinding(wanted, offered, adapter, review) {
  if (JSON.stringify(tuple(wanted)) === JSON.stringify(tuple(offered)) && adapter === undefined) return 'direct';
  if (adapter !== undefined && wanted.profile === offered.profile &&
      review === adapterReview(wanted, offered, adapter)) return 'adapter';
  throw Object.assign(Error('E_CONTRACT_SKEW: select the original pin or review an explicit adapter'),
    { code: 'E_CONTRACT_SKEW' });
}
