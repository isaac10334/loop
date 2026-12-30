import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runs } from './runs.js';

const scope = { account: 'a', environment: 'dev', project: 'p' };
const request = { ...scope, key: 'k', source: 'hello', recipe: 'uppercase-and-write-v1' as const };
const bytes = Buffer.from('HELLO');

for (const cancel of [false, true]) {
  test(`lost write reply survives restart and requires a matching receipt (cancel=${cancel})`, () => {
    const root = mkdtempSync(join(tmpdir(), 'write-recovery-'));
    const path = join(root, 'runs.sqlite');
    const provider = new Database(':memory:');
    provider.exec('CREATE TABLE writes(id TEXT, bytes BLOB)');
    let runs = new Runs(path, () => 1000);
    try {
      const id = runs.submit(request);
      const lease = runs.claim(id, 'first');
      runs.upload(lease, bytes);
      expect(() => runs.complete(lease)).toThrow();
      const write = (key: string, data: Uint8Array) => {
        provider.run('INSERT INTO writes VALUES(?,?)', [key, data]);
        throw new Error('reply lost');
      };
      expect(() => runs.dispatch(lease, write)).toThrow('reply lost');
      runs.close();
      runs = new Runs(path, () => 20000);
      expect(runs.submit(request)).toBe(id);
      if (cancel) runs.cancel(scope, id);
      runs.reconcile(id, () => null);
      const record = provider.query<{ id: string; bytes: Uint8Array; receipt: string }, [string]>(
        "SELECT id,bytes,'receipt-1' AS receipt FROM writes WHERE id=?"
      ).get(id)!;
      expect(() => runs.reconcile(id, () => ({ ...record, id: 'wrong' }))).toThrow();
      expect(() => runs.reconcile(id, () => ({ ...record, bytes: Buffer.from('wrong') }))).toThrow();
      expect(runs.inspect(scope, id)).toMatchObject({ status: 'reconciling', result: null });
      expect(() => runs.claim(id, 'retry')).toThrow();
      expect(() => runs.dispatch(lease, write)).toThrow();
      expect(provider.query('SELECT count(*) FROM writes').values()).toEqual([[1]]);
      runs.reconcile(id, () => record);
      expect(() => runs.reconcile(id, () => record)).toThrow();
      expect(runs.inspect(scope, id)).toMatchObject({
        status: cancel ? 'cancelled' : 'succeeded', receipt: 'receipt-1',
      });
      const db = new Database(path, { readonly: true });
      try {
        expect(db.query('SELECT bytes FROM usage').values()).toEqual(cancel ? [] : [[5]]);
      } finally {
        db.close();
      }
    } finally {
      provider.close();
      runs.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('a usage failure rolls back the result and leaves the same attempt recoverable', () => {
  const root = mkdtempSync(join(tmpdir(), 'run-rollback-'));
  const path = join(root, 'runs.sqlite');
  const runs = new Runs(path, () => 1000);
  const db = new Database(path);
  try {
    const id = runs.submit({ ...request, recipe: 'uppercase-v1' });
    const lease = runs.claim(id, 'worker');
    runs.upload(lease, bytes);
    expect(() => runs.dispatch(lease, () => {})).toThrow('write not reviewed');
    db.exec("CREATE TRIGGER fault BEFORE INSERT ON usage BEGIN SELECT RAISE(ABORT, 'usage failed'); END");
    expect(() => runs.complete(lease)).toThrow('usage failed');
    expect(runs.inspect(scope, id).status).toBe('running');
    expect(db.query('SELECT count(*) FROM results').values()).toEqual([[0]]);
    db.exec('DROP TRIGGER fault');
    runs.complete(lease);
    expect(db.query('SELECT count(*) FROM results JOIN usage USING(id)').values()).toEqual([[1]]);
  } finally {
    db.close();
    runs.close();
    rmSync(root, { recursive: true, force: true });
  }
});
