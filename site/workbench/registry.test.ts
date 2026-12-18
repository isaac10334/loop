import { expect, test } from 'bun:test';
import { catalog, disposition, limitedBody, registry, registryOrigin, releaseKey, validWorld } from './registry';
import { validateFrame } from '@loop-kit/ui';
import { cleared, gallery, listing } from './gallery';
import { outcome, review } from './detail';

test('download budget counts decoded chunks and cancels overflow before consuming the tail',async () => {
  let cancelled = false;
  const response = (size: number) => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(1,2));
      controller.enqueue(new Uint8Array(size));
      if (size === 2) controller.close();
    },
    cancel() { cancelled = true; },
  }));
  expect(new Uint8Array(await limitedBody(response(2),4))).toEqual(Uint8Array.of(1,2,0,0));
  expect(cancelled).toBeFalse();
  await expect(limitedBody(response(3),4)).rejects.toThrow('download limit');
  expect(cancelled).toBeTrue();
});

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

test('a blank release label and many WIT facets cannot break a gallery frame', () => {
  const rows = catalog({ components: Array.from({ length: 160 }, (_, i) => ({ ...row,
    release_id: i.toString(16).padStart(32, '0'), name: i ? `item ${i}` : ' '.repeat(48),
    wit_world: 'x'.repeat(120) + i,
  })) });
  const items = rows.map(r => listing(r, 'https://example.com'));
  const frame = validateFrame({ revision: 0, root: gallery(items, cleared, 0, true) });
  const encoded = JSON.stringify(frame);
  expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(65536);
  expect(encoded).toContain('(unnamed)');
  expect(encoded).toContain('item 29');
  expect(encoded).not.toContain('filter-purpose');
  expect(JSON.stringify(validateFrame({ revision: 1, root: gallery(items, { ...cleared, query: rows[159]!.witWorld }, 0, true) }))).toContain('item 159');
});

test('a large review and its denied receipt each fit a real Loop frame', () => {
  const ids = Array.from({ length: 64 }, (_, i) => '界'.repeat(100) + i);
  const release = catalog({ components: [{ ...row, requested_capabilities: ids }] })[0]!;
  const denied = disposition({ ok: false, outcome: 'denied', release_id: release.id, digest: release.sha256,
    denied_capabilities: ids, fuel_used: 0, output: null, receipt_sha256: 'e'.repeat(64) }, release, []);
  const origin = 'https://example.com';
  const detail = JSON.stringify(validateFrame({ revision: 1, root: review(listing(release, origin), origin, new Set(), true, false) }));
  const decision = JSON.stringify(validateFrame({ revision: 2, root: outcome(denied) }));
  expect(Buffer.byteLength(detail + denied.details)).toBeGreaterThan(65536);
  expect(Buffer.byteLength(detail)).toBeLessThanOrEqual(65536);
  expect(Buffer.byteLength(decision)).toBeLessThanOrEqual(65536);
  expect(detail).toContain('cap-toggle:63');
  expect(decision).toContain('DENIED');
  expect(JSON.parse(denied.details).denied_capabilities).toEqual(ids);
});

test('invalid WIT worlds never cause a publish request', async () => {
  for (const allowed of ['a', 'Z'.repeat(128), 'demo:pkg_name/world-2@0.1.0']) expect(validWorld(allowed)).toBe(true);
  let calls = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { calls++; return new Response(); } });
  const client = registry(server.url.href, '');
  try {
    for (const invalid of ['', 'x'.repeat(129), '🌏', '界', 'a b', 'a#b', 'a&b', 'world\n']) {
      await expect(client.publish(new File(['w'], 'test.wasm'), 'org', 'proj', 'test', '1', invalid, [])).rejects.toThrow('WIT world');
    }
    expect(calls).toBe(0);
  } finally { client.close(); server.stop(true); }
});

test('release identity includes canonical origin, release ID and digest', () => {
  const key = releaseKey('https://example.com', selected);
  expect(releaseKey('https://EXAMPLE.com:443/', selected)).toBe(key);
  expect(releaseKey('https://mirror.example.com', selected)).not.toBe(key);
  expect(releaseKey('https://example.com', { ...selected, id: 'f'.repeat(32) })).not.toBe(key);
  expect(releaseKey('https://example.com', { ...selected, sha256: 'f'.repeat(64) })).not.toBe(key);
});

test('even byte-identical releases require review through the current connection', async () => {
  let posts = 0;
  const serve = () => Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    if (req.method === 'POST') posts++;
    return Response.json({ components: [row] });
  }});
  const a = serve(), b = serve();
  const source = registry(a.url.href, ''), mirror = registry(b.url.href, '');
  try {
    const first = (await source.list())[0]!;
    const second = (await mirror.list())[0]!;
    expect(first).toEqual(second);
    await expect(mirror.preview(first, [])).rejects.toThrow();
    await expect(mirror.fork(first, 'dest', 'project')).rejects.toThrow();
    await expect(source.verify(second)).rejects.toThrow();
    await source.list();
    await expect(source.preview(first, [])).rejects.toThrow();
    mirror.close();
    await expect(mirror.preview(second, [])).rejects.toThrow();
    expect(posts).toBe(0);
  } finally {
    source.close(); mirror.close(); a.stop(true); b.stop(true);
  }
});

test('abort, deadline and an echoed token cannot produce a catalog', async () => {
  const token = `lc_${'d'.repeat(64)}`;
  let echo = false;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch() {
    if (!echo) await Bun.sleep(80);
    const result = { components: [{ ...row, name: echo ? token : 'valid' }] };
    return new Response(JSON.stringify(result).replace('lc_', '\\u006cc_'));
  }});
  const client = registry(server.url.href, token), impatient = registry(server.url.href, '', 10);
  try {
    const loading = client.list();
    client.close();
    await expect(loading).rejects.toThrow();
    await expect(impatient.list()).rejects.toThrow();
    echo = true;
    const unsafe = registry(server.url.href, token);
    try { await expect(unsafe.list()).rejects.toThrow('Unsafe registry response'); }
    finally { unsafe.close(); }
  } finally { impatient.close(); server.stop(true); }
});

test('only a reviewed origin can receive the session token', () => {
  expect(registryOrigin('http://127.0.0.1:1234/')).toBe('http://127.0.0.1:1234');
  for (const origin of ['http://example.org', 'http://localhost.example.org', 'https://user@host',
    'https://host/path', 'https://host/?x', 'file:///']) expect(() => registryOrigin(origin)).toThrow();
});
