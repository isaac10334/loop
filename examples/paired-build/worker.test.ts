import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runs } from '../run-recovery/runs.js';
import { source, artifactDigest } from './profile.js';
import { Builder } from './worker.js';

test('a build needs the host profile, exact source and independently pinned output', () => {
  const request = {
    account: 'owner', environment: 'desktop', project: 'answer',
    key: 'build', recipe: 'wat-v1' as const, source,
  };
  const unbound = new Runs(':memory:');
  const runs = new Runs(':memory:', Date.now, { source, artifactDigest });
  try {
    expect(() => unbound.submit(request)).toThrow();
    expect(() => runs.submit({ ...request, source: source + ' ' })).toThrow();
    const id = runs.submit(request);
    const lease = runs.claim(id, 'worker');
    expect(() => runs.upload(lease, Buffer.from(source))).toThrow('output mismatch');
    expect(() => runs.complete(lease)).toThrow('missing or corrupt upload');
    expect(runs.inspect(request, id).usage).toBe(0);
  } finally {
    unbound.close();
    runs.close();
  }
});

const compile = test.skipIf(process.env.LOOP_PAIRED_BUILD_TEST !== '1');

compile('revocation fences an active compiler and keeps the submission terminal', async () => {
  const builder = new Builder(':memory:');
  try {
    const id = builder.submit();
    const work = builder.work(id);
    builder.cancel(id);
    await expect(work).rejects.toThrow('lease lost');
    expect(builder.submit()).toBe(id);
    expect(builder.inspect(id)).toEqual({ status: 'cancelled', usage: 0 });
    expect(() => builder.work(id)).toThrow('not claimable');
  } finally {
    builder.close();
  }
});

compile('reclaim after loss, reopen one result and reject corrupt saved bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'loop-build-'));
  const path = join(root, 'jobs.sqlite');
  let now = 0;
  let builder = new Builder(path, () => now);
  try {
    const id = builder.submit();
    const expired = builder.work(id);
    expect(builder.progress(id)).toMatchObject({ attempts: 1, expires: 1000, deadline: 10000 });
    expect(() => builder.work(id)).toThrow('not claimable');
    now += 1000;
    await expect(expired).rejects.toThrow('lease lost');
    builder.close();
    builder = new Builder(path, () => now);
    expect(builder.current()).toBe(id);
    expect(builder.submit()).toBe(id);
    await builder.work(id);
    builder.close();
    builder = new Builder(path);
    expect(builder.submit()).toBe(id);
    expect(() => builder.work(id)).toThrow('not claimable');
    const { status, bytes, usage } = builder.inspect(id);
    expect(status).toBe('succeeded');
    expect(usage).toBe(1);
    const module = new WebAssembly.Module(Uint8Array.from(bytes!));
    const { answer } = new WebAssembly.Instance(module).exports;
    expect((answer as () => number)()).toBe(42);
    const db = new Database(path);
    try {
      db.run('UPDATE results SET bytes=? WHERE id=?', [Buffer.from('corrupt'), id]);
    } finally {
      db.close();
    }
    expect(() => builder.inspect(id)).toThrow('corrupt result');
  } finally {
    builder.close();
    rmSync(root, { recursive: true, force: true });
  }
});
