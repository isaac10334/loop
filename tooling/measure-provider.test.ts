import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

test('the guest pair rejects a shortened vector file before launching either host', () => {
  const root = resolve(import.meta.dir, '..');
  const dir = mkdtempSync(join(tmpdir(), 'loop-measure-vectors-'));
  try {
    const bytes = readFileSync(join(root, 'contracts/measure/vectors.json'));
    const vectors = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    const { cases } = JSON.parse(bytes.toString('utf8'));
    writeFileSync(join(dir, 'artifacts.json'), JSON.stringify({ vectors }));
    // Keep both result tags. The schema alone would accept this smaller corpus.
    writeFileSync(join(dir, 'vectors.json'), JSON.stringify({ version: 1, cases: [cases[1], cases[4]] }));
    const run = spawnSync('node', [join(root, 'examples/measure-provider/run.mjs'), join(dir, 'absent'), dir], {
      encoding: 'utf8', timeout: 10_000, windowsHide: true,
    });
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('vectors.json pin mismatch');
    expect(run.stdout).toBe('');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
