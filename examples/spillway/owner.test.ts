import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from './ledger.js';
import { reference } from './rules.js';

// Never put an invitation or a session URL into an assertion or command line.
function run(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawnSync([process.execPath, '--no-env-file', ...args], {
    cwd: import.meta.dir,
    env: { ...process.env, SPILLWAY_INSPECTOR: '', SPILLWAY_INSPECTOR_SHA256: '', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
    timeout: 10000,
  });
  return { code: child.exitCode, output: child.stdout.toString(), error: child.stderr.toString() };
}
test('an inspector pin mismatch fails before creating the ledger', () => {
  const dir = mkdtempSync(join(tmpdir(), 'controls-')),
    db = join(dir, 'state.db'),
    source = join(dir, 'controls.js');
  writeFileSync(source, 'export const install = undefined;');
  const result = run(['owner.ts', db, join(dir, 'private.json'), '0'], {
    SPILLWAY_INSPECTOR: source,
    SPILLWAY_INSPECTOR_SHA256: '0'.repeat(64),
  });
  expect(result.code).not.toBe(0);
  expect(result.error).toContain('E_INSPECTOR_PIN');
  expect(existsSync(db)).toBe(false);
});

test('operator preview is read only; a changed preview cannot take ownership', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-')),
    db = join(dir, 'world.sqlite'),
    input = join(dir, 'flow.json');
  const live = new Ledger(db, 0);
  try {
    const original = live.head();
    writeFileSync(input, JSON.stringify({ ...reference(2), component: '1'.repeat(64) }));
    const result = run(['owner.ts', db, 'preview', input]);
    expect(result.code).toBe(0);
    const preview = JSON.parse(result.output);
    expect(preview.boundary.digest).toBe(original.digest);
    preview.after[0].digest = '0'.repeat(64);
    const plan = join(dir, 'changed.json');
    writeFileSync(plan, JSON.stringify(preview));
    const denied = run(['owner.ts', db, join(dir, 'private.json'), '1', original.world, plan]);
    expect(denied.code).not.toBe(0);
    expect(denied.error).toContain('E_PREVIEW');
    expect(live.head()).toEqual(original);
  } finally {
    live.close();
  }
});

test('owner serves the packaged field-v1 kernel without a CLI source checkout', async () => {
  const { start } = await import('./owner.js');
  const dir = mkdtempSync(join(tmpdir(), 'field-owner-'));
  const owner = await start(join(dir, 'state.db'), 0);
  try {
    const response = await fetch(`${owner.origin}/kernel.wgsl`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(await Bun.file(join(import.meta.dir, 'pages.wgsl')).text());
  } finally {
    await owner.close();
  }
});
