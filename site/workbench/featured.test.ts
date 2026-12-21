import { describe, expect, test } from 'bun:test';
import { compareFeatured, featured, featuredOrigin, openSnapshot, snapshotFile } from './featured.js';

const source = '\uFEFFpackage demo:test;';
const wasm = new Uint8Array([0, 97, 115, 109, 13, 0, 1, 0]);
async function digest(data: Uint8Array<ArrayBuffer>) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), b => b.toString(16).padStart(2, '0')).join('');
}
async function fixture() {
  const entry = { release_id: 'a'.repeat(32), digest: await digest(wasm), source_sha256: await digest(new TextEncoder().encode(source)),
    org_slug: 'org', project_slug: 'project', name: 'Demo', version: '1', wit_world: 'demo:test/world', target: 'wasm32', license: 'MIT', revision: 'b'.repeat(40) };
  return { entry, source, wasm_base64: btoa(String.fromCharCode(...wasm)) };
}
const response = (data: unknown) => new Response(JSON.stringify(data));

describe('anonymous featured catalog', () => {
  test('origin policy rejects nonliteral loopback, credentials, paths and HTTP hosts', () => {
    expect(featuredOrigin('https://example.org:443/')).toBe('https://example.org');
    expect(featuredOrigin('http://127.0.0.1:1234')).toBe('http://127.0.0.1:1234');
    for (const raw of ['http://localhost', 'http://127.1', 'http://127.0.0.1.evil', 'https://user:pass@example.org', 'https://@example.org', 'https://example.org/a', 'https://example.org?x=1']) {
      expect(() => featuredOrigin(raw)).toThrow();
    }
  });
  test('verifies list and detail with credentialless bounded GET options', async () => {
    const item = await fixture(); const calls: { url: string; options: RequestInit }[] = [];
    const fetcher = (async (url: string | URL | Request, options?: RequestInit) => {
      calls.push({ url: String(url), options: options! });
      return response(calls.length === 1 ? { schema: 1, entries: [item.entry] } : { schema: 1, ...item });
    });
    const client = featured('https://example.org', fetcher);
    const [entry] = await client.list();
    const detail = await client.detail(entry!);
    expect(detail.source).toBe(source); expect(detail.wasm).toEqual(wasm);
    expect(calls.map(c => c.url)).toEqual(['https://example.org/api/v1/featured', `https://example.org/api/v1/featured/${item.entry.release_id}`]);
    for (const { options } of calls) {
      expect(options.method).toBe('GET'); expect(options.credentials).toBe('omit');
      expect(options.redirect).toBe('error'); expect(options.cache).toBe('no-store'); expect(options.headers).toBeUndefined();
    }
  });
  test('offline copies round-trip exact bytes and reject altered contents and origins', async () => {
    const {entry} = await fixture();
    const fetched = '2026-12-20T00:00:00.000Z';
    const detail = {entry, source, wasm};
    const file = snapshotFile(detail, 'https://example.org', fetched);
    expect(await openSnapshot(file)).toEqual({origin:'https://example.org', fetched, detail});
    const saved = JSON.parse(await file.text());
    for (const bad of [{...saved, origin:'https://secret@example.org'}, {...saved, fetched:'today'},
      {...saved, detail:{...saved.detail, source:'modified'}}, {...saved, detail:{...saved.detail, wasm_base64:'AAAA'}}]) {
      await expect(openSnapshot(new Blob([JSON.stringify(bad)]))).rejects.toThrow();
    }
    await expect(openSnapshot(new Blob([new Uint8Array(1024*1024+1)]))).rejects.toThrow();
  });
  test('matching target and world are declarations, not behavioral compatibility', async () => {
    const {entry} = await fixture();
    expect(compareFeatured(entry,entry)).toContain('Declared match only');
    expect(compareFeatured(entry,{...entry,wit_world:'other'})).toContain('Different world');
    expect(compareFeatured(entry,{...entry,target:'other'})).toContain('Different target');
  });
  test('matching hashes do not turn a core module into a Component', async () => {
    const item = await fixture();
    const core = new Uint8Array([0,97,115,109,1,0,0,0]);
    item.entry.digest = await digest(core);
    item.wasm_base64 = btoa(String.fromCharCode(...core));
    let count = 0;
    const client = featured('https://example.org', async () => response(++count === 1 ? {schema:1, entries:[item.entry]} : {schema:1, ...item}));
    const [entry] = await client.list();
    await expect(client.detail(entry!)).rejects.toThrow();
  });
  test('rejects malformed and oversized lists', async () => {
    const item = await fixture();
    for (const body of [{ schema: 2, entries: [] }, { schema: 1, entries: Array(17).fill(item.entry) },
      { schema: 1, entries: [item.entry, item.entry] }, { schema: 1, entries: [{ ...item.entry, revision: 'A'.repeat(40) }] },
      { schema: 1, entries: [], junk: 'x'.repeat(768 * 1024) }]) {
      const client = featured('https://example.org', (async () => response(body)));
      await expect(client.list()).rejects.toThrow();
    }
  });
  test('rejects changed identity, bad hashes, malformed encoding and oversized payloads', async () => {
    const item = await fixture();
    for (const bad of [
      { ...item, entry: { ...item.entry, name: 'Other' } }, { ...item, source: 'tampered' },
      { ...item, wasm_base64: 'AAAA' }, { ...item, wasm_base64: 'AA=!' },
      { ...item, source: 'x'.repeat(64 * 1024 + 1) }, { ...item, wasm_base64: 'A'.repeat(262148) },
    ]) {
      let count = 0;
      const client = featured('https://example.org', (async () => response(++count === 1 ? { schema: 1, entries: [item.entry] } : { schema: 1, ...bad })));
      const [entry] = await client.list(); await expect(client.detail(entry!)).rejects.toThrow();
    }
  });
  test('close and refreshed identities fence late replies', async () => {
    const item = await fixture(); let resolve!: (response: Response) => void; let count = 0;
    const client = featured('https://example.org', (async () => {
      if (++count === 1) return response({ schema: 1, entries: [item.entry] });
      return new Promise<Response>(r => { resolve = r; });
    }));
    const [entry] = await client.list();
    const pending = client.detail(entry!); client.close(); resolve(response({ schema: 1, ...item }));
    await expect(pending).rejects.toThrow();
    await expect(client.detail(entry!)).rejects.toThrow();
  });
});
