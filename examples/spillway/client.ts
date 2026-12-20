import type { Head, Receipt, Operation } from './ledger.js';
import type { Role } from './grants.js';
import { restore, MAX_EDITS } from './basin.js';

export type Ticket = { origin: string; world: string; generation: number; invitation: string; rules?: 1 | 2 };
export function verifyTicket(input: Ticket) {
  const address = new URL(input.origin);
  if (
    address.origin !== input.origin ||
    address.hostname !== '127.0.0.1' ||
    address.protocol !== 'http:' ||
    !address.port ||
    !/^[a-f0-9]{32}$/.test(input.world) ||
    !Number.isSafeInteger(input.generation) ||
    input.generation < 1 ||
    !/^[a-f0-9]{64}$/.test(input.invitation)
  )
    throw new Error('E_INVITATION');
  return input;
}
export async function connect(ticket: Ticket, signal: AbortSignal, request: typeof fetch = fetch) {
  const { origin, world, generation, invitation } = verifyTicket(ticket);
  const rules = ticket.rules ?? 1;
  if (rules !== 1 && rules !== 2) throw Error('E_RULES');
  async function post<T>(op: string, credential: string, body: unknown): Promise<T> {
    const response = await request(`${origin}/${op}`, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}`, Origin: origin },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.code || 'E_UNAVAILABLE');
    return data as T;
  }
  const { session, role, snapshot } = await post<{ session: string; role: Role; snapshot: Head }>(
    'join',
    invitation,
    { world, generation, rules },
  );
  if (
    !['bank', 'quay', 'watch'].includes(role) ||
    typeof session !== 'string' ||
    !/^[0-9a-f]{64}$/.test(session)
  )
    throw Error('E_SESSION');
  async function check(head: Head) {
    if (
      head.world !== world ||
      head.generation !== generation ||
      head.rules !== rules ||
      !Number.isSafeInteger(head.revision) ||
      head.revision < 0 ||
      head.revision > MAX_EDITS
    )
      throw new Error('E_FENCED');
    const state = restore(head.state);
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(state)));
    const digest = Array.from(new Uint8Array(bytes), (v) => v.toString(16).padStart(2, '0')).join('');
    if (digest !== head.digest) throw Error('E_DIGEST');
    return { ...head, state };
  }
  function checkedReceipt(r: Receipt, id: string) {
    // A retry may legitimately find an edit from a previous owner, never
    // another seat or a later generation than the one we joined.
    if (
      !r ||
      r.id !== id ||
      r.world !== world ||
      r.principal !== role ||
      role === 'watch' ||
      !Number.isSafeInteger(r.generation) ||
      r.generation < 1 ||
      r.generation > generation ||
      !Number.isSafeInteger(r.revision) ||
      r.revision < 1 ||
      r.revision > MAX_EDITS ||
      !Number.isSafeInteger(r.tickUs) ||
      r.tickUs < 0 ||
      ![r.stateDigest, r.requestDigest].every((v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v))
    )
      throw Error('E_RECEIPT');
    return r;
  }
  return {
    role,
    initial: await check(snapshot),
    async read() {
      return check((await post<{ snapshot: Head }>('snapshot', session, null)).snapshot);
    },
    async lookup(id: string) {
      const { receipt } = await post<{ receipt: Receipt | null }>('lookup', session, id);
      return receipt === null ? null : checkedReceipt(receipt, id);
    },
    async apply(op: Operation) {
      const id = op.id;
      return checkedReceipt((await post<{ receipt: Receipt }>('apply', session, op)).receipt, id);
    },
  };
}
