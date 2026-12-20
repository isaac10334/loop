import { test, expect, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger, type Principal, type Operation } from './ledger.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function path() {
  const d = mkdtempSync(join(tmpdir(), 'ledger-'));
  dirs.push(d);
  return join(d, 'ledger.sqlite');
}
const id = (n: number) => n.toString(16).padStart(32, '0');
const op = (n: number, base: number): Operation => ({ id: id(n), base, rules: 1, action: { kind: 'flow' } });
function grant(l: Ledger, role: Principal['role'] = 'bank'): Principal {
  const h = l.head();
  return { world: h.world, generation: h.generation, role };
}
function throws(code: string, fn: () => unknown) {
  expect(fn).toThrow(code);
}

test('unexpected live metadata or log changes stop edits before another acknowledgement', () => {
  for (const sql of ['UPDATE meta SET revision=2', 'UPDATE ops SET tick_us=tick_us+1']) {
    const file = path(),
      owner = new Ledger(file, 0),
      principal = grant(owner);
    try {
      owner.apply(principal, op(1, 0));
      const fault = new Database(file);
      try {
        fault.exec(sql);
      } finally {
        fault.close();
      }
      throws('E_CORRUPT', () => owner.apply(principal, op(2, sql.includes('meta') ? 2 : 1)));
      throws('E_CORRUPT', () => owner.lookup(principal, id(1)));
    } finally {
      owner.close();
    }
  }
});

test('lost acknowledgement, duplicate, collision, stale, observer and reconnect fencing', () => {
  const file = path(),
    a = new Ledger(file, 0),
    p = grant(a),
    watch = grant(a, 'watch');
  const first = a.apply(p, op(1, 0));
  expect(a.lookup(p, id(1))).toEqual(first);
  expect(a.apply(p, op(1, 0))).toEqual(first);
  throws('E_ID_CONFLICT', () => a.apply(p, op(1, 1)));
  throws('E_STALE', () => a.apply(p, op(2, 0)));
  throws('E_FORBIDDEN', () => a.apply(watch, op(2, 1)));
  const b = new Ledger(file, 1, p.world),
    fresh = grant(b);
  throws('E_FENCED', () => a.apply(p, op(2, 1)));
  throws('E_FENCED', () => a.head());
  throws('E_FENCED', () => b.lookup(p, id(1)));
  expect(b.lookup(fresh, id(1))).toEqual(first);
  expect(b.apply(fresh, op(1, 0))).toEqual(first);
  expect(b.apply(fresh, op(2, 1)).generation).toBe(2);
  throws('E_FENCED', () => new Ledger(file, 1, p.world));
  a.close();
  b.close();
  const c = new Ledger(file, 2, p.world);
  expect(c.head().revision).toBe(2);
  expect(c.head().generation).toBe(3);
  c.close();
});

test('simultaneous takeover has exactly one CAS winner', async () => {
  const file = path(),
    original = new Ledger(file, 0),
    world = original.head().world;
  const gate = new SharedArrayBuffer(4),
    workers = [
      new Worker(new URL('./race-worker.ts', import.meta.url)),
      new Worker(new URL('./race-worker.ts', import.meta.url)),
    ];
  let ready = 0;
  const outcomes = workers.map(
    (worker) =>
      new Promise<string>((resolve, reject) => {
        worker.onerror = (event) => reject(new Error(event.message));
        worker.onmessage = (event) => {
          if (event.data === 'ready') {
            if (++ready === 2) {
              Atomics.store(new Int32Array(gate), 0, 1);
              Atomics.notify(new Int32Array(gate), 0, 2);
            }
          } else resolve(event.data as string);
        };
        worker.postMessage({ file, world, gate });
      }),
  );
  expect((await Promise.all(outcomes)).sort()).toEqual(['E_FENCED', 'won']);
  throws('E_FENCED', () => original.head());
  original.close();
  workers.forEach((w) => w.terminate());
});

test('rejects unbounded, noncanonical or unknown request fields and bad grants', () => {
  const l = new Ledger(path(), 0),
    p = grant(l);
  throws('E_BAD_REQUEST', () => l.apply(p, { ...op(1, 0), extra: 'x'.repeat(100000) } as Operation));
  throws('E_BAD_REQUEST', () => l.apply(p, { ...op(1, 0), action: { kind: 'flow', slot: 0 } } as Operation));
  throws('E_BAD_REQUEST', () => l.apply(p, { ...op(1, 0), id: 'F'.repeat(32) }));
  throws('E_BAD_REQUEST', () => l.apply(p, { ...op(1, 0), base: Number.MAX_SAFE_INTEGER + 1 }));
  throws('E_BAD_REQUEST', () => l.lookup(p, 'x'.repeat(100000)));
  throws('E_BAD_REQUEST', () => l.apply({ ...p, extra: true } as Principal, op(1, 0)));
  expect(l.head().revision).toBe(0);
  l.close();
});

test('cold replay rejects tampered state, sequence, request, digest and invalid database', () => {
  for (const sql of [
    "UPDATE meta SET state='{}'",
    'UPDATE ops SET revision=2',
    "UPDATE ops SET principal=CASE WHEN principal='bank' THEN 'quay' ELSE 'bank' END",
    "UPDATE ops SET request='{}'",
    "UPDATE ops SET state_digest='bad'",
    'DELETE FROM ops',
  ]) {
    const file = path(),
      l = new Ledger(file, 0),
      p = grant(l);
    l.apply(p, op(1, 0));
    l.close();
    const db = new Database(file);
    db.exec(sql);
    db.close();
    throws('E_CORRUPT', () => new Ledger(file, 1, p.world));
  }
  const file = path();
  writeFileSync(file, 'not a database');
  throws('E_CORRUPT', () => new Ledger(file, 1));
});

test('4096 commits are bounded and old ids remain retrievable', () => {
  const l = new Ledger(path(), 0),
    p = grant(l);
  try {
    for (let i = 0; i < 4096; i++) l.apply(p, op(i, i));
    throws('E_CAPACITY', () => l.apply(p, op(4096, 4096)));
    expect(l.apply(p, op(0, 0)).revision).toBe(1);
  } finally {
    l.close();
  }
}, 120000);

test('a corrupt live head cannot be observed or advanced', () => {
  const file = path(),
    owner = new Ledger(file, 0),
    p = grant(owner);
  const db = new Database(file);
  db.exec("UPDATE meta SET digest='bad'");
  db.close();
  throws('E_CORRUPT', () => owner.head());
  throws('E_CORRUPT', () => owner.apply(p, op(1, 0)));
  owner.close();
});
