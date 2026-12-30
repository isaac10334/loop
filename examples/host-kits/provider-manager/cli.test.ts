import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { terminal } from './cli';

const prepare = ['acquire', 'configure', 'bind'];

test('terminal asks again after denial and revocation before restoring the effect', () => {
  const inputs = [...prepare, 'authorize', 'no', 'authorize', 'APPROVE', 'activate', 'revoke', 'restore', 'APPROVE', 'quit'];
  const questions: string[] = [];
  const frames: string[] = [];
  terminal(question => {
    questions.push(question);
    return inputs.shift() ?? null;
  }, frame => frames.push(frame));
  expect(questions.filter(question => question.includes('Type APPROVE'))).toHaveLength(3);
  expect(frames.map(frame => frame.split('\n')[0]!.includes('· 20 px ·'))).toEqual([
    false, false, false, false, false, false, true, false, true,
  ]);
});

function pipe(input: string, ...args: string[]) {
  return Bun.spawnSync([process.execPath, join(import.meta.dir, 'cli.ts'), ...args], {
    stdin: Buffer.from(input), stdout: 'pipe', stderr: 'pipe',
  });
}

test('piped commands cannot impersonate a terminal owner', () => {
  const result = pipe([...prepare, 'authorize', 'APPROVE', 'activate'].join('\n'));
  expect(result.exitCode).toBe(2);
  expect(result.stderr.toString()).toContain('--jsonl');
});

test('agent can prepare a binding but cannot approve, even with a queued response', () => {
  const requests = [...prepare, 'authorize'].map((action, revision) => JSON.stringify({ action, revision }));
  const result = pipe([...requests, 'APPROVE', '{"action":"activate","revision":4}', ''].join('\r\n'), '--jsonl');
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const replies = result.stdout.toString().trim().split('\n').map(line => JSON.parse(line));
  expect(replies).toHaveLength(6);
  expect(replies[2].actions).toContain('authorize');
  expect(replies[3].revision).toBe(4);
  expect(replies[3].actions).not.toContain('activate');
  expect(replies[4]).toEqual({ error: 'Invalid JSON' });
  expect(replies[5].step).toBe(0);
});
