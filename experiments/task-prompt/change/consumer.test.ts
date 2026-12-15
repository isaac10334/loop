import { test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Consumer, digest, bufferedFilesystemTool, type Candidate } from './consumer';
const grant = (c: Consumer, purpose: Parameters<Consumer['request']>[0], value: unknown) => c.approve(c.request(purpose, value));
const original = '{"greeting":"hello","punctuation":"!","untouched":42}\n';
async function fixture(fn: (c: Consumer, path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'loop-change-')); const path = join(dir, 'fixture.json');
  writeFileSync(path, original); const c = new Consumer(path);
  try { await fn(c, path); } finally { await c.close(); rmSync(dir, { recursive: true }); }
}
async function candidate(c: Consumer): Promise<Candidate> {
  const r = { kind: 'read-object' as const, object: 'fixture' as const, base: digest(original) };
  const before = await c.read(grant(c, 'read', r), r);
  return c.propose(grant(c, 'propose', { base: digest(before), variant: 'whole' }), before);
}
test('real fixture, substitution, independent check and idempotent single writer', () => fixture(async (c, path) => {
  c.replaceTool(bufferedFilesystemTool(path)); const p = await candidate(c);
  expect(p.diff).toContain('hello, world'); expect(readFileSync(path, 'utf8')).toBe(original);
  const result = c.inspect(grant(c, 'check', p), p); expect(result.ok).toBe(true);
  const req = { requestId: 'one', candidate: p, result };
  const g = grant(c, 'promote', req); expect(c.promote(g, 'one', p, result)).toBe('committed');
  expect(c.promote(g, 'one', p, result)).toBe('committed'); expect(c.generation).toBe(1);
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ greeting: 'hello, world', punctuation: '.', untouched: 42 });
  expect(c.promote(g, 'one', { ...p, after: '{}' }, result)).toBe('key-reuse');
}));
test('denial, modified gate, missing check and stale object fail closed', () => fixture(async (c, path) => {
  const r = { kind: 'read-object' as const, object: 'fixture' as const, base: digest(original) };
  const unapproved = c.request('read', r); await expect(c.read(unapproved, r)).rejects.toThrow();
  const denied = grant(c, 'read', r); c.deny(denied); await expect(c.read(denied, r)).rejects.toThrow();
  const g = grant(c, 'read', r); await expect(c.read({ ...g, intent: '{}' }, r)).rejects.toThrow();
  const swapped = grant(c, 'read', r); c.replaceTool(bufferedFilesystemTool(path)); await expect(c.read(swapped, r)).rejects.toThrow();
  const p = await candidate(c); const fake = { ok: true, detail: 'fake' };
  expect(c.promote(grant(c, 'promote', { requestId: 'fake', candidate: p, result: fake }), 'fake', p, fake)).toBe('rejected');
  const forged = { ...p, diff: 'forged', variant: 'unknown' as Candidate['variant'] };
  expect(c.inspect(grant(c, 'check', forged), forged).ok).toBe(false);
  const result = c.inspect(grant(c, 'check', p), p);
  expect(c.promote(grant(c, 'promote', { requestId: 'fake-result', candidate: p, result: fake }), 'fake-result', p, fake)).toBe('rejected');
  writeFileSync(path, original + ' ');
  expect(c.promote(grant(c, 'promote', { requestId: 'stale', candidate: p, result }), 'stale', p, result)).toBe('rejected');
  expect(c.generation).toBe(0);
}));
test('revoke aborts and joins pending read, denies promotion', () => fixture(async c => {
  let release!: () => void; let entered!: () => void;
  const started = new Promise<void>(r => { entered = r; }); const wait = new Promise<void>(r => { release = r; });
  const p = await candidate(c); const result = c.inspect(grant(c, 'check', p), p); const g = grant(c, 'promote', { requestId: 'x', candidate: p, result });
  c.replaceTool({ name: 'slow', async read() { entered(); await wait; return original; } });
  const r = { kind: 'read-object' as const, object: 'fixture' as const, base: digest(original) };
  const read = c.read(grant(c, 'read', r), r); await started; let closed = false;
  const close = c.close().then(() => { closed = true; }); await Promise.resolve(); expect(closed).toBe(false);
  release(); await expect(read).rejects.toThrow(); await close; expect(() => c.promote(g, 'x', p, result)).toThrow(); expect(c.generation).toBe(0);
}));
test('selectable variants have separate checker evidence', () => fixture(async c => {
  for (const variant of ['greeting', 'punctuation'] as const) {
    const p = c.propose(grant(c, 'propose', { base: digest(original), variant }), original, variant);
    expect(c.inspect(grant(c, 'check', p), p).ok).toBe(true);
  }
}));
