import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runs, type Lease } from './runs.js';

const scope = { account: 'a', environment: 'dev', project: 'p' };
const request = { ...scope, key: 'k', source: 'hello', recipe: 'uppercase-v1' as const };

function counts(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return db.query('SELECT (SELECT count(*) FROM results), (SELECT count(*) FROM usage)').values()[0];
  } finally {
    db.close();
  }
}

function start(path: string, id: string) {
  return Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, 'worker.ts'), path, id], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
  });
}

async function afterUpload(check: (
  path: string, worker: ReturnType<typeof start>, lease: Lease,
) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'run-recovery-'));
  const path = join(root, 'runs.sqlite');
  try {
    const client = new Runs(path, () => 1000);
    let id: string;
    try {
      id = client.submit(request);
    } finally {
      client.close();
    }
    const worker = start(path, id);
    const deadline = setTimeout(() => worker.kill('SIGKILL'), 8000);
    try {
      const reader = worker.stdout.getReader();
      let line = '';
      while (!line.includes('\n')) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('worker exited before upload');
        line += new TextDecoder().decode(chunk.value);
      }
      const lease: Lease = JSON.parse(line);
      expect(lease.id).toBe(id);
      expect(worker.exitCode).toBeNull();
      expect(counts(path)).toEqual([0, 0]);
      await check(path, worker, lease);
    } finally {
      clearTimeout(deadline);
      if (worker.exitCode === null) worker.kill('SIGKILL');
      await worker.exited;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('kill after upload, reconnect by run ID and fence the lost attempt', async () => {
  await afterUpload(async (path, worker, lost) => {
    worker.kill('SIGKILL');
    expect(await worker.exited).not.toBe(0);
    const db = new Database(path, { readonly: true });
    try {
      const upload = db.query('SELECT CAST(bytes AS TEXT) FROM uploads WHERE id=? AND epoch=?');
      expect(upload.values(lost.id, lost.epoch)).toEqual([['HELLO']]);
    } finally {
      db.close();
    }
    let now = 1000;
    const runs = new Runs(path, () => now);
    const { id } = lost;
    try {
      const view = runs.inspect(scope, id);
      expect(view.status).toBe('running');
      expect(view.result).toBeNull();
      expect(() => runs.claim(id, 'second')).toThrow();
      now += view.limits.leaseMs;
      const next = runs.claim(id, 'second');
      expect(() => runs.complete(lost)).toThrow();
      expect(counts(path)).toEqual([0, 0]);
      runs.upload(next, new TextEncoder().encode(view.request.source.toUpperCase()));
      runs.complete(next);
    } finally {
      runs.close();
    }

    // Lose the reply and reconnect once more. Neither retry nor late cancel wins.
    const retry = new Runs(path, () => now);
    try {
      expect(retry.submit(request)).toBe(id);
      retry.cancel(scope, id);
      expect(() => retry.complete(lost)).toThrow();
      const view = retry.inspect(scope, id);
      expect(view.status).toBe('succeeded');
      expect(new TextDecoder().decode(view.result!)).toBe('HELLO');
      expect(view.attempts.map(a => [a.epoch, a.worker, a.outcome])).toEqual([
        [1, 'first', 'expired'], [2, 'second', 'succeeded'],
      ]);
      expect(counts(path)).toEqual([1, 1]);
    } finally {
      retry.close();
    }
  });
}, 12000);

for (const mode of ['cancel first', 'race']) {
  test(`cancel and worker completion serialize across processes (${mode})`, async () => {
    await afterUpload(async (path, worker, { id }) => {
      const runs = new Runs(path, () => 1000);
      try {
        if (mode === 'cancel first') runs.cancel(scope, id);
        worker.stdin.write('x');
        worker.stdin.end();
        if (mode === 'race') runs.cancel(scope, id);
        const exit = await worker.exited;
        const view = runs.inspect(scope, id);
        if (mode === 'cancel first') expect(view.status).toBe('cancelled');
        if (view.status === 'cancelled') {
          expect(exit).toBe(2);
          expect(view.result).toBeNull();
          expect(counts(path)).toEqual([0, 0]);
        } else {
          expect(exit).toBe(0);
          expect(view.status).toBe('succeeded');
          expect(counts(path)).toEqual([1, 1]);
        }
      } finally {
        runs.close();
      }
    });
  }, 12000);
}
