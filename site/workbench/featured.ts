import { limitedBody } from './registry.js';

const fields = ['release_id', 'digest', 'source_sha256', 'org_slug', 'project_slug', 'name', 'version', 'wit_world', 'target', 'license', 'revision'] as const;
export type FeaturedEntry = Record<typeof fields[number], string>;
export type FeaturedDetail = { entry: FeaturedEntry; source: string; wasm: Uint8Array };
const invalid = () => new Error('Invalid featured response. Nothing verified.');
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}
function entry(value: unknown): FeaturedEntry {
  const row = record(value);
  for (const key of fields) if (typeof row[key] !== 'string' || (row[key] as string).length > 4096) throw invalid();
  if (!/^[0-9a-f]{32}$/.test(row.release_id as string) ||
      !/^[0-9a-f]{64}$/.test(row.digest as string) || !/^[0-9a-f]{64}$/.test(row.source_sha256 as string) ||
      !/^[0-9a-f]{40}$/.test(row.revision as string)) throw invalid();
  return Object.fromEntries(fields.map(key => [key, row[key]])) as FeaturedEntry;
}
export function featuredOrigin(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('Enter an HTTPS origin or HTTP 127.0.0.1 origin.'); }
  // URL normalizes alternate IPv4 spellings. Permit only the literal spelling for HTTP.
  const literalLocal = /^http:\/\/127\.0\.0\.1(?::[0-9]+)?\/?$/i.test(raw);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && literalLocal)) ||
      url.username || url.password || raw.includes('@') || url.pathname !== '/' || url.search || url.hash ||
      !/^https?:\/\/[^/?#]+\/?$/i.test(raw)) throw new Error('Use an HTTPS origin or HTTP 127.0.0.1, without credentials or path.');
  return url.origin;
}
async function hash(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
async function verifyDetail(data: Record<string, unknown>, selected?: FeaturedEntry): Promise<FeaturedDetail> {
  const actual = entry(data.entry);
  if (data.schema !== 1 || (selected && fields.some(key => actual[key] !== selected[key])) ||
      typeof data.source !== 'string' || typeof data.wasm_base64 !== 'string') throw invalid();
  const sourceBytes = new TextEncoder().encode(data.source);
  if (sourceBytes.length > 64 * 1024 || new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(sourceBytes) !== data.source) throw invalid();
  const encoded = data.wasm_base64;
  if (encoded.length > Math.ceil(192 * 1024 / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw invalid();
  let binary: string;
  try { binary = atob(encoded); } catch { throw invalid(); }
  if (binary.length > 192 * 1024 || !binary.startsWith('\0asm\x0d\0\x01\0') || btoa(binary) !== encoded) throw invalid();
  const wasm = Uint8Array.from(binary, c => c.charCodeAt(0));
  if (await hash(sourceBytes) !== actual.source_sha256 || await hash(wasm) !== actual.digest) throw invalid();
  return { entry: actual, source: data.source, wasm };
}

/** A user-held copy, never a fallback or evidence of current publication. */
export function snapshotFile(detail: FeaturedDetail, origin: string, fetched: string): Blob {
  let binary = '';
  for (const byte of detail.wasm) binary += String.fromCharCode(byte);
  return new Blob([JSON.stringify({ format: 'loop-featured-snapshot-v1', origin, fetched,
    detail: { schema: 1, entry: detail.entry, source: detail.source, wasm_base64: btoa(binary) } })], { type: 'application/json' });
}

export async function openSnapshot(file: Blob) {
  if (file.size > 1024 * 1024) throw invalid();
  const data = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())));
  if (data.format !== 'loop-featured-snapshot-v1' || typeof data.origin !== 'string' || data.origin.length > 2048 ||
      typeof data.fetched !== 'string' || !Number.isFinite(Date.parse(data.fetched)) ||
      new Date(data.fetched).toISOString() !== data.fetched) throw invalid();
  return { origin: featuredOrigin(data.origin), fetched: data.fetched, detail: await verifyDetail(record(data.detail)) };
}

export function compareFeatured(a: FeaturedEntry, b: FeaturedEntry) {
  if (a.target !== b.target) return `Different target: ${a.target} vs ${b.target}.`;
  if (a.wit_world !== b.wit_world) return `Different world: ${a.wit_world} vs ${b.wit_world}.`;
  return `Same target and world: ${a.target} · ${a.wit_world}. Declared match only; verify behavior separately.`;
}

export function featured(raw: string, fetcher: (url:string, init:RequestInit)=>Promise<Response> = fetch) {
  const origin = featuredOrigin(raw);
  const lifetime = new AbortController();
  let entries: FeaturedEntry[] = [];
  async function json(path: string) {
    lifetime.signal.throwIfAborted();
    const response = await fetcher(`${origin}/api/v1/featured${path}`, {
      method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) throw new Error(`Featured unavailable or withdrawn (HTTP ${response.status}).`);
    const bytes = await limitedBody(response, 768 * 1024);
    lifetime.signal.throwIfAborted();
    try { return record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); }
    catch { throw invalid(); }
  }
  return {
    origin,
    close() { entries = []; lifetime.abort(); },
    async list() {
      entries = [];
      const data = await json('');
      if (data.schema !== 1 || !Array.isArray(data.entries) || data.entries.length > 16) throw invalid();
      const rows = data.entries.map(entry);
      if (new Set(rows.map(row => row.release_id)).size !== rows.length) throw invalid();
      lifetime.signal.throwIfAborted();
      entries = rows;
      return rows;
    },
    async detail(selected: FeaturedEntry): Promise<FeaturedDetail> {
      if (!entries.includes(selected) || lifetime.signal.aborted) throw invalid();
      const data = await json(`/${selected.release_id}`);
      const result = await verifyDetail(data, selected);
      lifetime.signal.throwIfAborted();
      if (!entries.includes(selected)) throw invalid();
      return result;
    },
  };
}
