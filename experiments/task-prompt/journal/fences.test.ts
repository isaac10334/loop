import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Journal } from './journal';
const root = resolve(import.meta.dir, '../../..'), cli = join(root, 'target', 'debug', 'loop.exe');
const command = (...args: string[]) => Bun.spawnSync([cli, 'task', ...args, '--root', root, '--json'], { stdout: 'pipe', stderr: 'pipe' });
test('real CLI rejects stale pin and SQLite connections fence each other', () => {
  const p = command('plan', 'inspect'); expect(p.exitCode).toBe(0); const plan = JSON.parse(p.stdout.toString());
  const stale = command('run', 'inspect', '--expect', '0'.repeat(64)); expect(stale.exitCode).not.toBe(0);
  const dir = mkdtempSync(join(tmpdir(), 'loop-fence-'));
  try {
    const path = join(dir, 'journal.sqlite'), a = new Journal(path, () => 10), b = new Journal(path, () => 10); const c = a.create(plan), other = a.grant(c.run, c.execute, 'execute');
    const l = a.lease(c.run, c.execute, 100); expect(() => b.lease(c.run, other, 100)).toThrow();
    b.revoke(c.run, other, c.execute); expect(() => a.dispatch(l, c.execute)).toThrow(); expect(a.view(c.run, c.view).state).toBe('ready');
    const n = b.lease(c.run, other, 100); b.dispatch(n, other); expect(() => a.output(l, other, {})).toThrow();
    a.close(); b.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
