import { test, expect } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listen } from './server.js';
import { connect } from './client.js';
import { openMatch } from './grants.js';

const db = () => join(mkdtempSync(join(tmpdir(), 'spillway-')), 'ledger.sqlite');
const op = { id: 'a'.repeat(32), rules: 1, base: 0, action: { kind: 'dig', slot: 27 } } as const;
const signal = new AbortController().signal;
test('Only fresh scoped authority can edit; deny cross-origin, extensions and unapproved rules', async () => {
  const path = db(),
    first = await listen({ path, previous: 0 });
  try {
    const t = await first.invite('bank');
    const post = (origin: string, body: unknown) =>
      fetch(`${first.origin}/join`, {
        method: 'POST',
        headers: {
          Origin: origin,
          Authorization: `Bearer ${t.invitation}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    const joinRequest = { world: first.world, generation: first.generation, rules: 1 };
    expect((await post('https://other.invalid', joinRequest)).status).toBe(403);
    expect((await post(first.origin, { ...joinRequest, mod: 'unapproved' })).status).toBe(409);
    expect((await post(first.origin, { ...joinRequest, rules: 2 })).status).toBe(409);
    const bank = await connect(t, signal),
      quay = await connect(await first.invite('quay'), signal);
    await expect(connect(t, signal)).rejects.toThrow('E_INVITATION');
    const result = await bank.apply(op);
    await expect(quay.apply(op)).rejects.toThrow('E_STALE');
    expect(await quay.lookup(op.id)).toBeNull();
    const watch = await connect(await first.invite('watch'), signal);
    expect(watch.initial.digest).toBe(result.stateDigest);
    await expect(watch.apply({ ...op, base: 1 })).rejects.toThrow('E_FORBIDDEN');
    await first.revoke('quay');
    await expect(quay.apply({ ...op, base: 1 })).rejects.toThrow('E_SESSION');
    const next = await listen({ path, world: first.world, previous: 1 });
    try {
      await expect(bank.apply({ ...op, id: 'c'.repeat(32), base: 1 })).rejects.toThrow('E_FENCED');
      await expect(watch.read()).rejects.toThrow('E_FENCED');
      const fresh = await connect(await next.invite('bank'), signal);
      expect(await fresh.lookup(op.id)).toEqual(result);
      expect(await fresh.apply(op)).toEqual(result);
      expect((await fresh.read()).revision).toBe(1);
    } finally {
      await next.close();
    }
  } finally {
    await first.close();
  }
});

test('At most one grant per seat; honor invitation, session and match deadlines, and rate limits', async () => {
  let now = 0;
  const owner = await openMatch({ path: db(), previous: 0 }, () => now);
  const join = (id: string) => owner.join(id, owner.world, owner.generation, 1);
  try {
    const old = await owner.invite('bank');
    now = 120_000;
    expect(() => join(old)).toThrow('E_INVITATION');
    const a = join(await owner.invite('bank'));
    const read = () => owner.dispatch(a.session, 'snapshot', null);
    for (let i = 0; i < 40; i++) read();
    expect(read).toThrow('E_RATE');
    now += 40;
    read();
    now += 900_000;
    expect(read).toThrow('E_SESSION');
    const b = join(await owner.invite('quay'));
    await owner.invite('quay');
    expect(() => owner.dispatch(b.session, 'apply', op)).toThrow('E_SESSION');
    now = 3_600_000;
    await expect(owner.invite('watch')).rejects.toThrow('E_CLOSED');
  } finally {
    await owner.close();
  }
});
