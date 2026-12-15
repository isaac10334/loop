import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Journal } from './journal';
const root = resolve(import.meta.dir, '../../..');
const cli = join(root, 'target', 'debug', process.platform === 'win32' ? 'loop.exe' : 'loop');
function plan() { const p = Bun.spawnSync([cli, 'task', 'plan', 'inspect', '--root', root, '--json'], { stdout: 'pipe', stderr: 'pipe' }); if (p.exitCode !== 0) throw Error(p.stderr.toString()); return JSON.parse(p.stdout.toString()); }
function fixture(fn: (db: string) => void) { const dir = mkdtempSync(join(tmpdir(), 'loop-journal-')); try { fn(join(dir, 'journal.sqlite')); } finally { rmSync(dir, { recursive: true, force: true }); } }
const spawn = (args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, 'worker.ts'), ...args], { stdout: 'pipe', stderr: 'pipe' });

test('real CLI output survives process death before ACK and promotion dedupes after restart', () => fixture(db => {
  let j = new Journal(db); const p = plan(), c = j.create(p); j.close();
  const crash = spawn([db, 'output', c.run, c.execute, cli, root]); expect(crash.exitCode).toBe(73);
  j = new Journal(db); expect(j.view(c.run, c.view).state).toBe('output'); expect(() => j.lease(c.run, c.view, 1)).toThrow(); j.close();
  const ack = spawn([db, 'ack', c.run, c.execute, cli, root]); if (ack.exitCode) throw Error(ack.stderr.toString());
  j = new Journal(db); const v = j.view(c.run, c.view); expect(v.state).toBe('complete'); expect(v.result.digest).toBe(p.digest); expect(j.promote(c.run, c.execute, 'ack-1')).toEqual(v.result); expect(() => j.promote(c.run, c.execute, 'another')).toThrow(); j.close();
}));

test('lease fencing, uncertain effects, reconciliation, verification and revocation', () => fixture(db => {
  let now = 100; let j = new Journal(db, () => now); const c = j.create(plan()); const admin = j.grant(c.run, c.execute, 'execute');
  const l = j.lease(c.run, c.execute, 10); now = 101; j.dispatch(l, c.execute); now = 110; expect(j.expire(c.run, admin)).toBe('uncertain'); expect(() => j.output(l, c.execute, {})).toThrow(); expect(() => j.lease(c.run, admin, 10)).toThrow();
  j.close(); j = new Journal(db, () => now); j.reconcile(c.run, admin, { kind: 'absent' }); now = 120; const next = j.lease(c.run, c.execute, 10); now = 121; j.dispatch(next, c.execute); j.revoke(c.run, admin, c.execute); expect(() => j.output(next, c.execute, {})).toThrow(); expect(j.view(c.run, c.view).state).toBe('uncertain');
  j.reconcile(c.run, admin, { kind: 'output', value: { digest: 'wrong' } }); expect(() => j.promote(c.run, admin, 'bad')).toThrow(); expect(j.view(c.run, c.view).state).toBe('output');
  j.revoke(c.run, admin, c.view); expect(() => j.view(c.run, c.view)).toThrow(); expect(() => j.lease(c.run, c.execute, 1)).toThrow(); j.close();
}));

test('unstarted expiry is retryable and grants are isolated per run', () => fixture(db => {
  let now = 10; const j = new Journal(db, () => now), a = j.create(plan()), b = j.create(plan()); const l = j.lease(a.run, a.execute, 2);
  expect(() => j.view(b.run, a.view)).toThrow(); now = 11; expect(() => j.expire(a.run, a.execute)).toThrow(); now = 12; expect(j.expire(a.run, a.execute)).toBe('ready'); expect(() => j.dispatch(l, a.execute)).toThrow(); now = 13; const n = j.lease(a.run, a.execute, 2); expect(n.epoch).toBeGreaterThan(l.epoch); j.close();
}));
