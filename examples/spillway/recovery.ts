import type { Operation, Receipt } from './ledger.js';
import { MAX_EDITS } from './basin.js';

// Durable identity is the entire canonical request, not just a caller-chosen id.
// Keep only its coordinates and digest, never authority or an edit to resend.
export type Pending = { id: string; base: number; requestDigest: string };
export async function identify({ id, base, rules, action }: Operation): Promise<Pending> {
  const a = action.kind === 'flow' ? { kind: 'flow' } : { kind: action.kind, slot: action.slot };
  const bytes = new TextEncoder().encode(JSON.stringify({ id, base, rules, action: a }));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return {
    id,
    base,
    requestDigest: Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, '0')).join(''),
  };
}
function check(p: Pending): Pending {
  if (
    !p ||
    typeof p.id !== 'string' ||
    !/^[0-9a-f]{32}$/.test(p.id) ||
    !Number.isSafeInteger(p.base) ||
    p.base < 0 ||
    p.base >= MAX_EDITS ||
    typeof p.requestDigest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(p.requestDigest)
  )
    throw new Error('E_PENDING');
  return { id: p.id, base: p.base, requestDigest: p.requestDigest };
}
function confirm(p: Pending, r: Receipt) {
  if (r.id !== p.id || r.revision !== p.base + 1 || r.requestDigest !== p.requestDigest)
    throw Error('E_RECEIPT');
  return r;
}
export function recoveryCode(p: Pending, world: string, role: string) {
  return `${world}:${role}:${p.id}:${p.base}:${p.requestDigest}`;
}
export function parseCode(code: string, world: string, role: string) {
  const [expected, seat, id, base, digest, ...extra] = code.split(':');
  if (expected !== world || seat !== role || !['bank', 'quay'].includes(role)) throw Error('E_PENDING_SCOPE');
  if (extra.length || !base || !/^(0|[1-9]\d{0,3})$/.test(base)) throw Error('E_PENDING');
  return check({ id: id!, base: Number(base), requestDigest: digest! });
}
type Store = Pick<Storage, 'setItem' | 'removeItem' | 'getItem'>;
export function pendingEdit(storage: Store, world: string, role: string) {
  const key = `spillway.pending.v1.${world}.${role}`;
  function read(): Pending | undefined {
    const text = storage.getItem(key);
    if (text !== null) return check(JSON.parse(text));
  }
  function begin(op: Pending) {
    if (read()) throw new Error('Reconcile the earlier edit first.');
    storage.setItem(key, JSON.stringify(check(op)));
  }
  function clear(id: string) {
    if (read()?.id === id) storage.removeItem(key);
  }
  function settle(id: string, receipt: Receipt) {
    const p = read();
    if (!p || receipt.world !== world || receipt.principal !== role || p.id !== id)
      throw new Error('E_RECEIPT');
    confirm(p, receipt);
    clear(id);
  }
  return { read, begin, clear, settle };
}

export function refused(error: unknown) {
  return (
    error instanceof Error &&
    [
      'E_STALE',
      'E_RULES',
      'E_RATE',
      'E_FORBIDDEN',
      'E_BAD_REQUEST',
      'E_CAPACITY',
      'E_ID_CONFLICT',
      'E_SESSION',
      'E_FENCED',
      'E_CLOSED',
    ].includes(error.message)
  );
}

type Service = { apply(op: Operation): Promise<Receipt>; lookup(id: string): Promise<Receipt | null> };
export async function submit(service: Service, operation: Operation) {
  const snapshot = structuredClone(operation),
    p = await identify(snapshot);
  let result: Receipt;
  try {
    result = await service.apply(snapshot);
  } catch (error) {
    if (refused(error)) throw error;
    const prior = await service.lookup(p.id).catch(() => null);
    if (!prior) throw new Error('Outcome unknown. Check before retrying.');
    result = prior;
  }
  return confirm(p, result);
}
