import { expect, test } from 'bun:test';
import { catalog, disposition, registryOrigin } from './registry';

const row = {
  name: 'echo', version: '1.0.0', wit_world: 'invoke-v1', visibility: 'private',
  org_slug: 'lab', project_slug: 'default', release_id: 'a'.repeat(32),
  digest: 'c'.repeat(64), requested_capabilities: ['demo:notes/read'],
};
const selected = catalog({ components: [row] })[0]!;

test('empty is not offline; a fork is distinct even with identical bytes', () => {
  expect(catalog({ components: [] })).toEqual([]);
  const copy = { ...row, release_id: 'b'.repeat(32), forked_from_release_id: row.release_id };
  expect(catalog({ components: [row, copy] }).map(c => c.id)).toEqual([row.release_id, copy.release_id]);
  for (const input of [[], {}, null, { components: [row, row] }, { components: [row, {}] },
    { components: [{ ...row, digest: 'bad' }] }, { components: [{ ...row, requested_capabilities: null }] }]) {
    expect(() => catalog(input)).toThrow();
  }
});

test('a successful status or guest payload cannot stand in for a pinned receipt', () => {
  const reply = { ok: true, outcome: 'executed', fuel_used: 10, output: { ok: false, outcome: 'denied' },
    release_id: row.release_id, digest: row.digest, denied_capabilities: [], receipt_sha256: 'd'.repeat(64) };
  const read = (value: unknown) => disposition(value, selected, row.requested_capabilities);
  expect(read(reply).code).toBe('EXECUTED');
  expect(read({ ...reply, ok: false, outcome: 'failed' }).code).toBe('FAILED');
  expect(read({ ...reply, outcome: 'inspection_only', fuel_used: 0 }).code).toBe('INSPECTION ONLY');
  expect(() => disposition(reply, selected, [])).toThrow();
  for (const patch of [{ ok: false }, { fuel_used: -1 }, { release_id: 'b'.repeat(32) }, { digest: 'e'.repeat(64) },
    { outcome: 'unknown' }, { denied_capabilities: ['other'] }, { receipt_sha256: '' }]) {
    expect(() => read({ ...reply, ...patch })).toThrow();
  }
});

test('legacy grant lists that cannot be reviewed do not mask other records', () => {
  for (const patch of [{ name: ' ' }, { version: 'x'.repeat(4097) }, { requested_capabilities: ['x', 'x'] },
    { requested_capabilities: ['a'.repeat(300)] }, { requested_capabilities: Array.from({length: 65}, (_, n) => `${n}`) }]) {
    const [safe, unsafe] = catalog({ components: [row, { ...row, ...patch, release_id: 'b'.repeat(32) }] });
    expect(safe?.reviewBlocked).toBe(false);
    expect(unsafe?.reviewBlocked).toBe(true);
  }
});

test('whitespace cannot disguise a distinct permission in the review UI', () => {
  for (const id of [' demo:notes/read', 'demo:notes/read ', 'demo:notes/ read', 'demo:notes/  read',
    'demo:notes/\u00a0read', 'demo:notes/\u3000read', 'demo:notes/\tread', 'demo:notes/\u200bread']) {
    const [blocked, healthy] = catalog({ components: [
      { ...row, release_id: 'b'.repeat(32), requested_capabilities: [...row.requested_capabilities, id] },
      { ...row, name: 'Notes reader' },
    ] });
    expect(blocked?.reviewBlocked).toBe(true);
    expect(blocked?.capabilities).toEqual([]);
    expect(healthy?.reviewBlocked).toBe(false);
  }
});

test('a valid multibyte grant list reaches frame budgeting intact', () => {
  const ids = Array.from({ length: 64 }, (_, i) => '界'.repeat(254) + String(i).padStart(2, '0'));
  const [large, healthy] = catalog({ components: [
    { ...row, release_id: 'b'.repeat(32), requested_capabilities: ids }, row,
  ] });
  expect(large?.reviewBlocked).toBe(false);
  expect(large?.capabilities).toEqual(ids);
  expect(healthy).toEqual(selected);
});

test('only a reviewed origin can receive the session token', () => {
  expect(registryOrigin('http://127.0.0.1:1234/')).toBe('http://127.0.0.1:1234');
  for (const origin of ['http://example.org', 'http://localhost.example.org', 'https://user@host',
    'https://host/path', 'https://host/?x', 'file:///']) expect(() => registryOrigin(origin)).toThrow();
});
