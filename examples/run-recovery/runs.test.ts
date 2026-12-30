import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Runs } from './runs.js';

const scope = { account: 'a', environment: 'dev', project: 'p' };
const request = { ...scope, key: 'k', source: 'hello', recipe: 'uppercase-v1' as const };
const output = new TextEncoder().encode('HELLO');
let now: number;
let runs: Runs;
let id: string;
const inspect = () => runs.inspect(scope, id);

beforeEach(() => {
  now = 1000;
  runs = new Runs(':memory:', () => now);
  id = runs.submit(request);
});
afterEach(() => runs.close());

test('a retry pins the reviewed source and cannot switch account, environment or project', () => {
  now += 50;
  expect(runs.submit(request)).toBe(id);
  expect(() => runs.submit({ ...request, source: 'changed' })).toThrow();
  for (const field of ['account', 'environment', 'project']) {
    const other = { ...scope, [field]: 'other' };
    expect(() => runs.inspect(other, id)).toThrow();
    expect(() => runs.cancel(other, id)).toThrow();
    expect(runs.submit({ ...request, ...other })).not.toBe(id);
  }
  expect(inspect()).toMatchObject({ status: 'queued', queueMs: 50, attempts: [] });
});

test('cancellation before a claim stops the queue clock', () => {
  now += 50;
  runs.cancel(scope, id);
  now += 1000;
  runs.cancel(scope, id);
  expect(inspect()).toMatchObject({ status: 'cancelled', queueMs: 50, attempts: [] });
  expect(() => runs.claim(id, 'late')).toThrow();
});

test('heartbeat renews only a live lease and preserves its worker across the old deadline', () => {
  const { leaseMs } = inspect().limits;
  const lease = runs.claim(id, 'first');
  const forged = { ...lease, token: 'wrong' };
  now += leaseMs - 1;
  expect(() => runs.heartbeat(forged)).toThrow();
  expect(() => runs.upload(forged, output)).toThrow();
  runs.heartbeat(lease);
  const expires = now + leaseMs;
  expect(inspect().attempts[0]).toMatchObject({ worker: 'first', heartbeat: now, expires });
  now++;
  expect(() => runs.claim(id, 'second')).toThrow();
  runs.upload(lease, output);
  expect(() => runs.complete(forged)).toThrow();
  now = expires;
  expect(() => runs.heartbeat(lease)).toThrow();
  expect(() => runs.complete(lease)).toThrow();
  const next = runs.claim(id, 'second');
  expect(next.epoch).toBe(lease.epoch + 1);
  expect(() => runs.upload({ ...next, epoch: lease.epoch }, output)).toThrow();
  expect(() => runs.complete(next)).toThrow();
  expect(inspect().result).toBeNull();
});

test('reject oversized input, oversized output and wrong bytes before acceptance', () => {
  const { maxBytes } = inspect().limits;
  expect(() => runs.submit({ ...request, key: 'big', source: 'x'.repeat(maxBytes + 1) })).toThrow();
  const lease = runs.claim(id, 'worker');
  expect(() => runs.upload(lease, new Uint8Array(maxBytes + 1))).toThrow();
  expect(() => runs.upload(lease, new TextEncoder().encode('OTHER'))).toThrow();
  expect(() => runs.complete(lease)).toThrow();
  expect(inspect().result).toBeNull();
});

test('a worker cannot renew past the total execution budget', () => {
  const { leaseMs, maxRunMs } = inspect().limits;
  expect(leaseMs).toBeGreaterThan(1);
  const deadline = now + maxRunMs;
  const lease = runs.claim(id, 'worker');
  runs.upload(lease, output);
  while (now + leaseMs - 1 < deadline) {
    now += leaseMs - 1;
    runs.heartbeat(lease);
  }
  now = deadline;
  expect(() => runs.complete(lease)).toThrow();
  expect(() => runs.claim(id, 'replacement')).toThrow();
  expect(inspect().status).toBe('failed');
});

test('exhausted attempts remain failed across duplicate submissions', () => {
  const { leaseMs, maxAttempts } = inspect().limits;
  for (let i = 0; i < maxAttempts; i++) {
    runs.claim(id, 'worker');
    now += leaseMs;
  }
  expect(() => runs.claim(id, 'extra')).toThrow();
  expect(runs.submit(request)).toBe(id);
  expect(inspect().status).toBe('failed');
  expect(inspect().attempts).toHaveLength(maxAttempts);
});

for (const winner of ['cancelled', 'succeeded'] as const) {
  test(`${winner} stays terminal when cancellation and completion cross`, () => {
    const lease = runs.claim(id, 'worker');
    runs.upload(lease, output);
    if (winner === 'succeeded') runs.complete(lease);
    runs.cancel(scope, id);
    expect(() => runs.complete(lease)).toThrow();
    expect(() => runs.claim(id, 'late')).toThrow();
    expect(runs.submit(request)).toBe(id);
    expect(inspect().status).toBe(winner);
    expect(inspect().attempts[0]?.outcome).toBe(winner);
    expect(inspect().result).toEqual(winner === 'succeeded' ? output : null);
  });
}
