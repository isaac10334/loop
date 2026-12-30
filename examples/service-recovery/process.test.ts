import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const command = [process.execPath, '--no-env-file', join(import.meta.dir, 'worker.ts')];

async function interrupt(path: string, phase: string) {
  const child = Bun.spawn([...command, path, 'east', phase], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
  });
  const deadline = setTimeout(() => child.kill('SIGKILL'), 8000);
  try {
    const reader = child.stdout.getReader();
    let line = '';
    while (!line.includes('\n')) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('owner exited before checkpoint');
      line += new TextDecoder().decode(chunk.value);
    }
    const signal = JSON.parse(line);
    expect(signal.phase).toBe(phase);
    expect(signal.handle).toBeString();
    expect(child.exitCode).toBeNull();
    child.kill('SIGKILL');
    expect(await child.exited).not.toBe(0);
    return signal.handle as string;
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null) child.kill('SIGKILL');
    await child.exited;
  }
}

for (const phase of ['before', 'after']) {
  test(`kill owner ${phase} commit, reconcile at a new endpoint before retry`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'service-recovery-'));
    try {
      const path = join(root, 'service.sqlite');
      const stale = await interrupt(path, phase);
      const replacement = Bun.spawnSync([...command, path, 'west'], {
        stdin: Buffer.from(stale), stdout: 'pipe', stderr: 'inherit', timeout: 8000,
      });
      expect(replacement.exitCode).toBe(0);
      const original = { owner: 'alice', version: 0 };
      const transferred = { owner: 'bob', version: 1 };
      expect(JSON.parse(replacement.stdout.toString())).toEqual({
        outcome: phase === 'before' ? 'absent' : 'committed',
        initial: phase === 'before' ? original : transferred,
        final: transferred,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);
}
