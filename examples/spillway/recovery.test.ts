import { test, expect } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { identify, parseCode, recoveryCode, pendingEdit, submit } from './recovery.js';
import { connect } from './client.js';
import { Ledger } from './ledger.js';
import { listen } from './server.js';

const one = { id: 'a'.repeat(32), base: 0, rules: 1, action: { kind: 'dig', slot: 27 } } as const;
const signal = new AbortController().signal;
test('Lost request is unknown; lost response is recoverable after fresh same-seat join', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'spill-proof-')), 'state.sqlite');
  const owner = await listen({ path, previous: 0 });
  try {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, v: string) => {
        values.set(key, v);
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
    };
    const marker = pendingEdit(storage, owner.world, 'quay');
    const client = await connect(await owner.invite('quay'), signal);
    const key = await identify(one);
    marker.begin(key);
    const drop = async () => {
      throw new Error('connection lost');
    };
    await expect(submit({ ...client, apply: drop }, one)).rejects.toThrow('Outcome unknown');
    expect(await client.lookup(one.id)).toBeNull();
    expect(marker.read()?.id).toBe(one.id);
    expect(() => marker.begin({ ...key, id: 'b'.repeat(32) })).toThrow('Reconcile');
    expect((await client.read()).revision).toBe(0);
    // This deliberately uses the original operation, never a new edit or id.
    await expect(
      submit(
        {
          apply: async (op) => {
            await client.apply(op);
            return drop();
          },
          lookup: drop,
        },
        one,
      ),
    ).rejects.toThrow('Outcome unknown');
    expect((await client.read()).revision).toBe(1);
    const other = await connect(await owner.invite('bank'), signal);
    expect(await other.lookup(one.id)).toBeNull();
    const resumed = await connect(await owner.invite('quay'), signal);
    await expect(client.read()).rejects.toThrow('E_SESSION');
    const recovered = pendingEdit(storage, owner.world, 'quay');
    const receipt = await resumed.lookup(recovered.read()!.id);
    expect(receipt?.stateDigest).toBe(resumed.initial.digest);
    recovered.settle(one.id, receipt!);
    expect(values.size).toBe(0);
    expect(Ledger.inspect(path)).toEqual({ world: owner.world, generation: 1, revision: 1 });
  } finally {
    await owner.close();
  }
});

test('a collision after lost acknowledgement never resolves a different request', async () => {
  const owner = await listen({
    path: join(mkdtempSync(join(tmpdir(), 'spill-conflict-')), 'state.sqlite'),
    previous: 0,
  });
  try {
    const client = await connect(await owner.invite('bank'), signal);
    const first = await client.apply(one);
    const second = { ...one, action: { kind: 'flow' } } as const;
    const dropConflict = async () => {
      try {
        await client.apply(second);
      } catch {}
      throw Error('dropped');
    };
    await expect(submit({ ...client, apply: dropConflict }, second)).rejects.toThrow('E_RECEIPT');
    await expect(submit({ ...client, apply: async () => first }, second)).rejects.toThrow('E_RECEIPT');
    const key = await identify(second);
    let text: string | null = null;
    const marker = pendingEdit(
      {
        getItem: () => text,
        setItem: (_, v) => {
          text = v;
        },
        removeItem: () => {
          text = null;
        },
      },
      owner.world,
      'bank',
    );
    const code = recoveryCode(key, owner.world, 'bank');
    expect(() => parseCode(code, owner.world, 'quay')).toThrow('E_PENDING_SCOPE');
    expect(() => parseCode(code, 'other', 'bank')).toThrow('E_PENDING_SCOPE');
    marker.begin(parseCode(code, owner.world, 'bank'));
    expect(() => marker.settle(one.id, first)).toThrow('E_RECEIPT');
    expect(() => marker.settle(one.id, { ...first, requestDigest: key.requestDigest, revision: 2 })).toThrow(
      'E_RECEIPT',
    );
    expect(marker.read()).toEqual(key);
    expect(() => parseCode(one.id, owner.world, 'bank')).toThrow('E_PENDING');
  } finally {
    await owner.close();
  }
});
