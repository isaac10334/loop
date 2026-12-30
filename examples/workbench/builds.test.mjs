import { test } from 'node:test';
import assert from 'node:assert/strict';
import { builds } from './builds.mjs';

test('a superseded worker cannot publish after the replacement completes', async () => {
  let finish, disposed = 0;
  const jobs = builds(async () => ({
    build: (id, { onCompiling }) => id === 1 ? new Promise(resolve => {
      finish = () => { onCompiling(); resolve({ value: 1 }); };
    }) : { value: id },
    dispose() { disposed++; },
  }));
  const stale = jobs.run(1, () => assert.fail('late progress'));
  await Promise.resolve();
  assert.equal((await jobs.run(2)).value, 2);
  finish();
  assert.equal(await stale, undefined);
  assert.equal(disposed, 2);
});

test('cancel during acquisition releases the lease without starting a worker', async () => {
  let disposed = false;
  const jobs = builds(async () => ({
    build: () => assert.fail('started after cancel'),
    dispose() { disposed = true; },
  }));
  const pending = jobs.run({});
  jobs.cancel();
  assert.equal(await pending, undefined);
  assert(disposed);
});
