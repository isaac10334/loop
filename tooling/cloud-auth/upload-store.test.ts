import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeskStore } from './desk';
import { maxComponentBytes, RegistryError } from './private-registry';
import { maxChunkBytes, type Publish } from './upload-store';

const owner = { issuer: 'https://example.test', organizationId: 'org', tenant: 'red', subject: 'a', principal: 'alice' };
const pin: Publish = { action: 'publish', name: 'sample', version: '1', world: 'test', digest: 'a'.repeat(64),
  parent: { releaseId: 'b'.repeat(32), digest: 'c'.repeat(64) } };
const first = { offset: 0, data: Buffer.from('abc') };

test('a reopened desk resumes only the exact account, binding and intent, and can discard staging independently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-upload-'));
  const path = join(dir, 'desk.sqlite');
  const settings = { environment: 'test', bootstrap: false };
  let desk = new DeskStore(path, { ...settings, bootstrap: true });
  try {
    const grants = new Set([owner]);
    expect(desk.access(owner, grants, { action: 'organization', name: 'Saved' }).status).toBe(200);
    desk.upload(owner, 'v1', pin, 1, first);
    desk.close();
    desk = new DeskStore(path, settings);
    for (const actor of [{ ...owner, tenant: 'blue' }, { ...owner, subject: 'b' }, { ...owner, principal: 'bob' }]) {
      expect(desk.upload(actor, 'v1', pin, 2)).toHaveLength(0);
    }
    expect(desk.upload(owner, 'v2', pin, 2)).toHaveLength(0);
    expect(desk.upload(owner, 'v1', { ...pin, parent: undefined }, 2)).toHaveLength(0);
    expect(desk.upload(owner, 'v1', pin, 2, { offset: 3, data: Buffer.from('d') }).toString()).toBe('abcd');
    expect(desk.upload(owner, 'v1', pin, 3, first).toString()).toBe('abcd');
    desk.close();
    const db = new Database(path);
    try { db.exec('DROP TABLE IF EXISTS registry_uploads'); } finally { db.close(); }
    desk = new DeskStore(path, settings);
    const view = desk.access(owner, grants);
    expect(view.status === 200 && view.organizations[0].name).toBe('Saved');
    expect(desk.upload(owner, 'v1', pin, 4)).toHaveLength(0);
  } finally {
    desk.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a gap, conflict, overlap or oversized append leaves the prefix unchanged', () => {
  const desk = new DeskStore(':memory:');
  try {
    const append = (offset: number, data: Buffer) => desk.upload(owner, 'v1', pin, 1, { offset, data });
    append(0, first.data);
    for (const offset of [0, 2, 4]) expect(() => append(offset, Buffer.from('cde'))).toThrow(RegistryError);
    for (const size of [0, maxChunkBytes + 1]) expect(() => append(3, Buffer.alloc(size))).toThrow(RegistryError);
    expect(desk.upload(owner, 'v1', pin, 1).toString()).toBe('abc');
    desk.clearUpload(owner, 'v1', pin);
    for (let i = 0; i < maxComponentBytes; i += maxChunkBytes) append(i, Buffer.alloc(maxChunkBytes));
    expect(() => append(maxComponentBytes, first.data)).toThrow(RegistryError);
    expect(desk.upload(owner, 'v1', pin, 1)).toHaveLength(maxComponentBytes);
  } finally { desk.close(); }
});

test('per-account and desk quotas expire from the first write despite retries', () => {
  const desk = new DeskStore(':memory:');
  try {
    for (const binding of ['a', 'b', 'c']) desk.upload(owner, binding, pin, 1, first);
    expect(() => desk.upload(owner, 'd', pin, 1, first)).toThrow(RegistryError);
    for (let i = 0; i < 29; i++) desk.upload({ ...owner, subject: String(i) }, 'a', pin, 1, first);
    expect(() => desk.upload({ ...owner, subject: 'other' }, 'a', pin, 1, first)).toThrow(RegistryError);
    expect(desk.upload(owner, 'a', pin, 86_400_000, first)).toEqual(first.data);
    expect(desk.upload(owner, 'a', pin, 86_400_001)).toHaveLength(0);
    expect(desk.upload(owner, 'd', pin, 86_400_001, first)).toEqual(first.data);
  } finally { desk.close(); }
});
