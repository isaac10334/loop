import { featuredOrigin } from './featured.js';
import { hash, limitedBody } from './registry.js';

const labels = ['name', 'version', 'target', 'contract'] as const;
export type Kit = Readonly<Record<typeof labels[number] | 'packageSha256' | 'manifestSha256', string> & {sizeBytes: number}>;
const pin = (x: unknown): x is string => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const label = (x: unknown): x is string => typeof x === 'string' && /^[!-~]{1,256}$/.test(x);
function check(ok: unknown): asserts ok { if (!ok) throw new Error('Invalid kit response.'); }
function record(x: unknown): Record<string, unknown> {
  check(x && typeof x === 'object' && !Array.isArray(x));
  return x as Record<string, unknown>;
}
function entry(item: unknown): Kit {
  const row = record(item);
  check(Object.keys(row).length === 7 && labels.every(key => label(row[key])));
  check(pin(row.packageSha256) && pin(row.manifestSha256) && typeof row.sizeBytes === 'number' &&
    Number.isInteger(row.sizeBytes) && row.sizeBytes > 0 && row.sizeBytes <= 2 * 1024 * 1024);
  return Object.freeze(row) as Kit;
}
function decode(bytes: ArrayBuffer) {
  return record(JSON.parse(new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes)));
}
function binary(encoded: unknown) {
  check(typeof encoded === 'string');
  const text = atob(encoded);
  check(btoa(text) === encoded);
  return Uint8Array.from(text, c => c.charCodeAt(0)).buffer;
}

// Inspect bytes, never materialize paths. The host separately enforces portable
// paths and manifest schema. Dependency resolution belongs to Cargo and npm.
async function inspect(bytes: ArrayBuffer, row: Kit, signal: AbortSignal) {
  check(bytes.byteLength === row.sizeBytes && await hash(bytes) === row.packageSha256);
  const envelope = decode(bytes);
  check(envelope.schema === 1 && Object.keys(envelope).length === 3);
  const manifest = binary(envelope.manifest);
  check(manifest.byteLength <= 1024 * 1024 && await hash(manifest) === row.manifestSha256);
  const data = decode(manifest);
  check(data.schema === 1 && labels.every(key => row[key] === data[key]));
  check(Array.isArray(data.providers) && data.providers.length > 0 && data.providers.length <= 32);
  const blobs = record(envelope.blobs);
  const sizes = new Map<string, number>();
  let count = 0, total = 0;
  const providers: string[] = [];
  for (const item of data.providers) {
    const provider = record(item);
    check(label(provider.id) && label(provider.kind));
    const files = Object.values(record(provider.files));
    check(files.length && (count += files.length) <= 512);
    providers.push(`${provider.id} · ${provider.kind} · ${files.length} file${files.length === 1 ? '' : 's'}`);
    for (const digest of files) {
      signal.throwIfAborted();
      check(pin(digest));
      let size = sizes.get(digest);
      if (size === undefined) {
        const blob = binary(blobs[digest]);
        check(await hash(blob) === digest);
        size = blob.byteLength; sizes.set(digest, size);
      }
      total += size; check(total <= 16 * 1024 * 1024);
    }
  }
  check(sizes.size === Object.keys(blobs).length);
  signal.throwIfAborted();
  return {bytes, providers};
}

export class ManifestPinError extends Error {}

/** Anonymous, bounded and deliberately separate from the operator session. */
export async function kitCatalog(raw: string, signal: AbortSignal, fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch) {
  const origin = featuredOrigin(raw);
  async function get(suffix: string, limit: number, lifetime: AbortSignal) {
    const request = AbortSignal.any([signal, lifetime, AbortSignal.timeout(15_000)]);
    request.throwIfAborted();
    const response = await fetcher(`${origin}/api/v1/featured-kits${suffix}`, {
      signal: request, method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    check(response.status === 200 && response.headers.get('cache-control')?.split(',').some(v => v.trim().toLowerCase() === 'no-store'));
    const bytes = await limitedBody(response, limit);
    request.throwIfAborted();
    return bytes;
  }
  const menu = decode(await get('', 64 * 1024, signal));
  check(menu.schema === 1 && Object.keys(menu).length === 2 && Array.isArray(menu.kits) && menu.kits.length <= 16);
  const kits = Object.freeze(menu.kits.map(entry));
  check(new Set(kits.map(k => k.packageSha256)).size === kits.length);
  return { origin, kits, async verify(row: Kit, selection: AbortSignal, expectedManifest = '') {
    check(kits.includes(row));
    if (expectedManifest !== '') {
      if (!pin(expectedManifest.toLowerCase())) throw new ManifestPinError('Enter 64 hexadecimal characters for the manifest SHA-256.');
      if (expectedManifest.toLowerCase() !== row.manifestSha256) {
        throw new ManifestPinError('This kit does not match your manifest SHA-256. No package was requested.');
      }
    }
    const bytes = await get(`/${row.packageSha256}`, row.sizeBytes, selection);
    return inspect(bytes, row, AbortSignal.any([signal, selection]));
  }};
}
