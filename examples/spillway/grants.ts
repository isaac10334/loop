import { randomBytes } from 'node:crypto';
import { defineCapability } from '@loop-kit/capabilities';
import { createHost, type Scope } from '@loop-kit/host';
import { Ledger, type Principal } from './ledger.js';

export type Role = Principal['role'];
type Seat = { role: Role; expires: number };
type Session = Seat & { scope: Scope; principal: Principal; credit: number; last: number };
const token = () => randomBytes(32).toString('hex');
const match = defineCapability<Ledger>({ id: 'example:spillway/ledger', version: '1.0.0' });
const deny = (code: string): never => {
  throw new Error(code);
};

/** Trusted single process. Neither the role names nor the advertised port confer authority. */
export async function openMatch(
  settings: { path: string; previous: number; world?: string; boundary?: import('./rules.js').Boundary },
  clock = () => performance.now(),
) {
  if (settings.previous && !settings.world) deny('E_WORLD');
  const host = createHost();
  host.define(match, { name: 'Spillway', description: 'Dedicated, ordered basin simulation.' });
  host.provide(
    match,
    {
      create: () => new Ledger(settings.path, settings.previous, settings.world, settings.boundary),
      dispose: (ledger) => ledger.close(),
    },
    { lifetime: 'shared' },
  );
  const root = host.scope({ name: 'Match owner' });
  try {
    const ledger = (await root.acquire(match)).value;
    const { world, generation, rules: currentRules } = ledger.head();
    const invitations = new Map<string, Seat>(),
      clients = new Map<string, Session>();
    const end = clock() + 60 * 60_000;
    function active() {
      if (root.signal.aborted || clock() >= end) deny('E_CLOSED');
    }
    async function revoke(role: Role) {
      for (const [id, ticket] of invitations) if (ticket.role === role) invitations.delete(id);
      for (const [id, seat] of clients)
        if (seat.role === role) {
          clients.delete(id);
          await seat.scope.revoke();
        }
    }
    async function invite(role: Role) {
      if (!['quay', 'bank', 'watch'].includes(role)) deny('E_ROLE');
      await revoke(role);
      active();
      ledger.head();
      if ([...invitations.values(), ...clients.values()].some((s) => s.role === role)) deny('E_OCCUPIED');
      const key = token();
      invitations.set(key, { role, expires: Math.min(end, clock() + 120_000) });
      return key;
    }
    function join(key: string, requestedWorld: string, epoch: number, rules: number) {
      active();
      const seat = invitations.get(key);
      if (!seat || clock() >= seat.expires) return deny('E_INVITATION');
      if (requestedWorld !== world || epoch !== generation) deny('E_FENCED');
      if (rules !== currentRules) deny('E_RULES');
      const snapshot = ledger.head();
      invitations.delete(key);
      const session = token(),
        now = clock(),
        scope = root.scope({ name: seat.role });
      clients.set(session, {
        role: seat.role,
        scope,
        principal: { world, generation, role: seat.role },
        expires: Math.min(end, now + 15 * 60_000),
        credit: 40,
        last: now,
      });
      return { session, role: seat.role, snapshot };
    }
    // Resolve only after body acquisition. No suspension between authority,
    // current-generation check and transaction, even on a reused connection.
    function dispatch(session: string, op: 'snapshot' | 'lookup' | 'apply', value: unknown) {
      active();
      const seat = clients.get(session),
        now = clock();
      if (!seat || seat.scope.signal.aborted || now >= seat.expires) return deny('E_SESSION');
      seat.credit = Math.min(40, seat.credit + (now - seat.last) / 40);
      seat.last = now;
      const cost = op === 'apply' ? 2 : 1;
      if (seat.credit < cost) deny('E_RATE');
      seat.credit -= cost;
      switch (op) {
        case 'snapshot':
          return { snapshot: ledger.head() };
        case 'lookup':
          return { receipt: ledger.lookup(seat.principal, value as string) };
        case 'apply':
          return { receipt: ledger.apply(seat.principal, value as Parameters<Ledger['apply']>[1]) };
        default:
          return deny('E_BAD_REQUEST');
      }
    }
    return {
      world,
      generation,
      rules: currentRules,
      invite,
      revoke,
      join,
      dispatch,
      close: () => host[Symbol.asyncDispose](),
    };
  } catch (e) {
    await host[Symbol.asyncDispose]();
    throw e;
  }
}
