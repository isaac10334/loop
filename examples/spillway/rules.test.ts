import { test, expect } from 'bun:test';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { Ledger } from './ledger.js';
import { connect } from './client.js';
import { listen } from './server.js';
import { reference } from './rules.js';
const proposed = { ...reference(2), component: '1'.repeat(64) };
const signal = new AbortController().signal;
const op = { id: '3'.repeat(32), base: 0, action: { kind: 'dig', slot: 27 }, rules: 1 } as const;
const path = () => join(mkdtempSync(join(tmpdir(), 'boundary-')), 'basin.sqlite');

test('staged flow transition checks the saved head, fences previous sessions and replays both versions', async () => {
  const db = path(),
    first = await listen({ path: db, previous: 0 });
  try {
    const player = await connect(await first.invite('bank'), signal);
    const stale = Ledger.preview(db, proposed);
    const one = await player.apply(op);
    const next = { path: db, world: first.world, previous: 1 };
    await expect(listen({ ...next, boundary: stale.boundary })).rejects.toThrow('E_FENCED');
    const stage = Ledger.preview(db, proposed);
    expect(stage.firstDifference).toBe(0);
    expect((await player.read()).revision).toBe(1);
    const second = await listen({ ...next, boundary: stage.boundary });
    try {
      await expect(player.read()).rejects.toThrow('E_FENCED');
      const renewed = await second.invite('bank');
      await expect(connect({ ...renewed, rules: 1 }, signal)).rejects.toThrow('E_RULES');
      const client = await connect(renewed, signal);
      expect(client.initial.rules).toBe(2);
      expect(await client.lookup(op.id)).toEqual(one);
      const flow = { ...op, base: 1, id: '4'.repeat(32), action: { kind: 'flow' } } as const;
      await expect(client.apply(flow)).rejects.toThrow('E_RULES');
      expect((await client.apply({ ...flow, rules: 2 })).stateDigest).toBe(stage.after[0]!.digest);
      const exported = { ...reference(1), component: 'c'.repeat(64) };
      const back = Ledger.preview(db, exported);
      expect(back.boundary.flow).toEqual(exported);
      for (const bad of [
        { ...exported, component: 'builtin:v2' },
        { ...proposed, component: 'builtin:v1' },
        { ...exported, table: proposed.table },
      ]) {
        expect(() => Ledger.preview(db, bad)).toThrow('E_FLOW');
      }
      const third = await listen({ ...next, previous: 2, boundary: back.boundary });
      try {
        const restored = await connect(await third.invite('quay'), signal);
        expect(restored.initial.rules).toBe(1);
        expect((await restored.apply({ ...flow, base: 2 })).stateDigest).toBe(back.after[0]!.digest);
      } finally {
        await third.close();
      }
    } finally {
      await second.close();
    }
    const cold = new Ledger(db, 3, first.world);
    expect(cold.head()).toMatchObject({ revision: 3, generation: 4, rules: 1 });
    cold.close();
    const broken = new Database(db);
    broken.exec('DELETE FROM transitions WHERE generation=2');
    broken.close();
    expect(() => new Ledger(db, 4, first.world)).toThrow('E_CORRUPT');
  } finally {
    await first.close();
  }
});

test('invalid tables never take ownership, including direct operator activation', () => {
  const db = path(),
    first = new Ledger(db, 0);
  try {
    for (const index of [0, 1, 2, 32]) {
      const boundary = Ledger.preview(db, proposed).boundary;
      boundary.flow.table[index] ^= 1;
      expect(() => new Ledger(db, 1, first.head().world, boundary)).toThrow('E_FLOW');
    }
    const { digest, ...other } = Ledger.preview(db, proposed).boundary;
    const disguised = Object.assign(
      Object.create({
        get digest() {
          return digest;
        },
      }),
      other,
      { headDigest: digest },
    );
    expect(() => new Ledger(db, 1, first.head().world, disguised)).toThrow('E_FLOW');
    expect(first.head().generation).toBe(1);
  } finally {
    first.close();
  }
});

test('losing two opposite switches is detectable even with no intervening edit', () => {
  const file = path(),
    a = new Ledger(file, 0),
    world = a.head().world;
  a.close();
  new Ledger(file, 1, world, Ledger.preview(file, proposed).boundary).close();
  new Ledger(file, 2, world, Ledger.preview(file, reference(1)).boundary).close();
  const db = new Database(file);
  db.exec('DELETE FROM transitions');
  db.close();
  expect(() => new Ledger(file, 3, world)).toThrow('E_CORRUPT');
});
