import { restore, type State, type Action } from './basin.js';
import type { Head } from './ledger.js';
import { createHash } from 'node:crypto';

export function frame(head: Head) {
  const { height, water, spoil } = restore(head.state);
  return { kind: 'snapshot', revision: head.revision, payload: [1, spoil, ...height, ...water] };
}
export function intent(bytes: unknown): Action {
  if (Array.isArray(bytes) && bytes.length === 2) {
    const [kind, slot] = bytes;
    if (Number.isInteger(slot) && slot >= 0 && slot < 64 && (kind === 1 || kind === 2))
      return { kind: kind === 1 ? 'dig' : 'fill', slot };
    if (kind === 3 && slot === 0) return { kind: 'flow' };
  }
  throw new Error('E_INTENT');
}
// Mirror the public field descriptor digest independently from the Rust guest.
// Rust rounds each intermediate multiplication to f32, not just the final sum.
export function fieldDigest(state: State) {
  const s = restore(state),
    f = Math.fround;
  const h = createHash('sha256').update('loopkit:field-v1\0');
  for (let i = 0; i < 64; i++) {
    const m = Math.min(1, s.water[i]! / 8);
    const b = Buffer.alloc(44);
    b.writeUInt32LE(i);
    b.writeUInt32LE(8, 4);
    [
      (i % 8) - 4,
      Math.floor(i / 8) - 4,
      1,
      s.height[i]! / 16,
      0.025,
      m,
      f(0.55) - f(f(0.3) * m),
      f(0.43) + f(f(0.08) * m),
      f(0.24) + f(f(0.45) * m),
    ].forEach((v, j) => b.writeFloatLE(v, 8 + 4 * j));
    h.update(b);
  }
  return h.digest('hex');
}
