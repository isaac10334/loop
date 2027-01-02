import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runs } from '../run-recovery/runs';
import { controls } from './controls';
import { execution } from './owner';
import { artifactDigest, source } from './profile';
import { report } from './recovery';
import { Builder } from './worker';

test('reopen a lost worker without pairing, claiming or replaying it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paired-restart-'));
  const path = join(dir, 'private.db');
  let now = 0;
  const clock = () => now;
  try {
    const initial = new Builder(path, clock);
    const id = initial.submit();
    initial.close();
    const runs = new Runs(path, clock, { source, artifactDigest });
    // Simulate a crash after the claim commits, before upload.
    const lease = runs.claim(id, 'desktop');
    runs.close();
    const relay = execution(new Builder(path, clock));
    const app = controls('', false, { relay, direct: execution(new Builder(':memory:')) });
    try {
      async function inspect() {
        const state = await app.request('state', { route: 'relay' });
        expect(state.progress).toMatchObject({ id, attempts: 1, usage: 0, status: 'running' });
        return report(state.progress!, 'relay', false);
      }
      now = 999;
      expect((await inspect()).title).toBe('Build in progress');
      now++;
      const alert = await inspect();
      expect(alert.title).toBe('Worker lease expired');
      expect(alert.advice).toContain('9 s remained');
      expect(alert.summary).toBe('Loopback · Browser relay mode\nWorker lease expired\nAttempts 1 of 3\nAccepted builds 0 · No build fee');
      expect((await app.request('state', { route: 'direct' })).status).toBe('empty');
      await expect(app.request('retry', {})).rejects.toThrow();
      expect(() => relay.retry()).toThrow('Inspect first');
      now = 10_000;
      expect((await inspect()).title).toBe('Run deadline reached');
      const journal = new Runs(path, clock, { source, artifactDigest });
      try {
        expect(() => journal.heartbeat(lease)).toThrow('lease lost');
        expect(() => journal.claim(id, 'desktop')).toThrow('run limit reached');
      } finally { journal.close(); }
      expect(relay.status()).toMatchObject({ id, attempts: 1, usage: 0, status: 'failed' });
    } finally { await app.close(); }
  } finally { rmSync(dir, { recursive: true }); }
});

test('the final lease can finish until expiry and only allowlisted facts are copied', () => {
  const run = { id: crypto.randomUUID(), status: 'running' as const, attempts: 3, maxAttempts: 3,
    observed: 2999, expires: 3000, deadline: 10000, usage: 0, source, artifactDigest,
    error: 'private/path', ticket: 'secret', pin: 'private' };
  expect(report(run, 'direct', true).title).toBe('Build in progress');
  const lost = report({ ...run, observed: 3000 }, 'direct', true);
  expect(lost.summary).toBe('Paired · Native direct mode\nAttempt limit reached\nAttempts 3 of 3\nAccepted builds 0 · No build fee');
  expect(report({ ...run, status: 'cancelled' }, 'direct', true).title).toBe('Run cancelled');
  expect(report({ ...run, status: run.error }, 'relay', false).summary).not.toContain(run.error);
});

test('a damaged result blocks only its route and never traps the local controller', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paired-damage-'));
  const path = join(dir, 'private.db');
  try {
    const builder = new Builder(path);
    builder.submit();
    builder.close();
    const db = new Database(path);
    db.run("UPDATE runs SET state=json_set(state, '$.status', 'succeeded')");
    db.close();
    const app = controls('', false, {
      relay: execution(new Builder(path)), direct: execution(new Builder(':memory:')),
    });
    try {
      const state = await app.request('state', {});
      expect(state.status).toBe('unavailable');
      expect(state.progress).toBeUndefined();
      expect(state.id).toBeUndefined();
      await expect(app.request('pair', { route: 'relay', code: 'unused' })).rejects.toThrow('journal');
      expect((await app.request('state', { route: 'direct' })).status).toBe('empty');
      await app.request('reset', {});
      await app.request('stop', {});
    } finally { await app.close(); }
  } finally { rmSync(dir, { recursive: true }); }
});

test('the laptop cannot infer a live worker from a running journal entry', () => {
  const info = report({ status: 'running', usage: 0 }, 'relay', false);
  expect(info.title).toBe('No final result reported');
  expect(info.advice).toContain('desktop');
});
