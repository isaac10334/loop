/** Real external-CLI drill. Use only a reviewed, previously built project. */
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { connect } from './client.js';
import { follow, type Evidence } from './native.js';
import { listen } from './server.js';
import { fieldDigest } from './bridge.js';
import { initial, step } from './basin.js';
import { submit } from './recovery.js';
import type { Operation, Receipt } from './ledger.js';

const [, , cli, project, output, ...extra] = process.argv;
if (!cli || !project || !output || extra.length)
  throw Error('usage: bun verify.ts CLI built-project new-private-directory');
const folder = resolve(output),
  path = join(folder, 'match.sqlite');
mkdirSync(folder);
const owner = await listen({ path, previous: 0 });
const controller = new AbortController(),
  signal = controller.signal;
const timeout = setTimeout(() => controller.abort(), 90000);
const operation = (base: number): Operation => ({
  id: randomUUID().replaceAll('-', ''),
  base,
  rules: 1,
  action: { kind: 'flow' },
});
let native: Promise<number> | undefined;
try {
  const editor = await connect(await owner.invite('quay'), signal);
  const watch = await connect(await owner.invite('watch'), signal);
  await assert.rejects(watch.apply(operation(0)), /E_FORBIDDEN/);
  const dug = step(initial(), { kind: 'dig', slot: 27 });
  const flowed = step(dug, { kind: 'flow' });
  const frames: Evidence[] = [],
    receipts: Receipt[] = [];
  const first = Promise.withResolvers<void>();
  native = follow(await owner.invite('bank'), resolve(cli), resolve(project), signal, {
    shot: join(folder, 'initial.png'),
    // A scripted E press exercises the guest input and intent path. Do not
    // use the OS keyboard during the test. It is not a keyboard latency test.
    control: (head) => (head.revision === 0 ? 64 : undefined),
    committed: (receipt) => receipts.push(receipt),
    presented(frame) {
      frames.push(frame);
      if (frame.revision === 1) first.resolve();
      if (frame.revision >= 2) controller.abort();
    },
  });
  await Promise.race([
    first.promise,
    native.then(() => {
      throw Error('Native stopped before dig');
    }),
  ]);
  const atOne = await watch.read();
  assert.deepEqual(atOne.state, dug);
  assert.equal(atOne.digest, receipts[0]?.stateDigest);
  await assert.rejects(editor.apply(operation(0)), /E_STALE/);
  const flow = operation(1);
  const result = await submit(
    {
      ...editor,
      apply: async (op) => {
        await editor.apply(op);
        throw Error('Dropped response after commit');
      },
    },
    flow,
  );
  assert.equal(result.revision, 2);
  assert.equal(await native, 2);
  assert.deepEqual(
    frames.map((f) => f.revision),
    [0, 1, 2],
  );
  assert.deepEqual(
    frames.map((f) => f.meshSha256),
    [initial(), dug, flowed].map(fieldDigest),
  );
  assert.equal(frames[1]?.descriptorBytes, 64);
  assert.equal(frames[2]?.stateDigest, result.stateDigest);
  // Use a distinct transport lifetime. Closing the viewport revokes its
  // client-side operations; the match must remain independently recoverable.
  const recovery = AbortSignal.timeout(10000);
  const old = await connect(await owner.invite('watch'), recovery);
  const next = await listen({ path, previous: owner.generation, world: owner.world });
  try {
    await assert.rejects(old.read(), /E_FENCED/);
    const current = await connect(await next.invite('quay'), recovery);
    assert.deepEqual(current.initial.state, flowed);
    assert.deepEqual(await current.lookup(flow.id), result);
    assert.equal(current.initial.digest, result.stateDigest);
    assert.equal(current.initial.revision, 2);
    console.log(
      JSON.stringify({
        frames,
        commitGenerations: [receipts[0]?.generation, result.generation],
        generation: current.initial.generation,
        revision: current.initial.revision,
        observerDenied: true,
        staleDenied: true,
        oldFenced: true,
      }),
    );
  } finally {
    await next.close();
  }
} finally {
  controller.abort();
  clearTimeout(timeout);
  await native?.catch(() => {});
  await owner.close();
}
