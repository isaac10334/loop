import { test, expect } from 'bun:test';
import { initial } from './basin.js';
import { connect } from './client.js';
import { identify } from './recovery.js';
import type { Receipt } from './ledger.js';
const op = { id: 'b'.repeat(32), base: 0, rules: 1, action: { kind: 'flow' } } as const;
const world = 'a'.repeat(32),
  generation = 2;
const ticket = { world, generation, origin: 'http://127.0.0.1:8888', invitation: 'b'.repeat(64) };
const state = initial(),
  digest = Bun.SHA256.hash(JSON.stringify(state), 'hex');
const snapshot = { world, generation, revision: 1, rules: 1, state, digest };
const signal = new AbortController().signal;

test('damaged snapshot and foreign, future or inconsistent receipts fail before presentation', async () => {
  const good: Receipt = {
    world,
    generation: 1,
    principal: 'bank',
    tickUs: 4,
    stateDigest: digest,
    revision: 1,
    id: op.id,
    requestDigest: (await identify(op)).requestDigest,
  };
  let receipt: Receipt = good;
  const response = { session: 'c'.repeat(64), role: 'bank', snapshot: { ...snapshot } };
  const request = Object.assign(
    async (url: RequestInfo | URL) => Response.json(String(url).endsWith('/join') ? response : { receipt }),
    { preconnect: fetch.preconnect },
  );
  const client = await connect(ticket, signal, request);
  expect(await client.lookup(op.id)).toEqual(good);
  for (const patch of [
    { principal: 'quay' as const },
    { world: 'f'.repeat(32) },
    { generation: 3 },
    { generation: 0 },
    { id: '0'.repeat(32) },
    { tickUs: -1 },
    { stateDigest: 'short' },
    { revision: 4097 },
  ]) {
    receipt = { ...good, ...patch };
    await expect(client.lookup(op.id)).rejects.toThrow('E_RECEIPT');
    await expect(client.apply(op)).rejects.toThrow('E_RECEIPT');
  }
  response.snapshot.digest = '0'.repeat(64);
  await expect(connect(ticket, signal, request)).rejects.toThrow('E_DIGEST');
});
