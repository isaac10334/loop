import type { CatalogComponent } from './catalog.js';

const digestPattern = /^[a-f0-9]{64}$/;
const releasePattern = /^[a-f0-9]{32}$/;
export type Release = CatalogComponent & {
  origin: 'cloud'; org: string; project: string; parent?: string;
};

export class RegistryError extends Error {}
function check(ok: unknown): asserts ok {
  if (!ok) throw new RegistryError('Invalid registry response. No result verified.');
}
function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  check(typeof value === 'string' && value.trim().length > 0);
  return value;
}
function strings(value: unknown): string[] {
  check(Array.isArray(value));
  return value.map(text);
}
function canReview(labels: string[], caps: string[]): boolean {
  // DOM text and accessible names can collapse whitespace. Never normalize
  // distinct grant IDs into a single apparent permission.
  return caps.length <= 64 && new Set(caps).size === caps.length &&
    caps.every(id => !/\s/u.test(id)) &&
    [...labels, ...caps].every(value => value.length <= 256 && value.trim().length > 0 && !/[\p{Cc}\p{Cf}]/u.test(value));
}
function release(value: unknown): Release {
  const row = record(value);
  const id = text(row.release_id);
  const sha256 = text(row.digest);
  const org = text(row.org_slug), project = text(row.project_slug);
  check(Array.isArray(row.requested_capabilities) && row.requested_capabilities.every(c => typeof c === 'string'));
  const capabilities: string[] = row.requested_capabilities;
  check(releasePattern.test(id) && digestPattern.test(sha256));
  check(row.visibility === 'public' || row.visibility === 'private');
  check(typeof row.name === 'string' && typeof row.version === 'string');
  const world = text(row.wit_world);
  // Some legacy releases have blank names or duplicate grants. Keep unrelated
  // releases browsable but never offer actions on a partial grant list.
  const reviewable = canReview([org, project, row.name, row.version, world], capabilities);
  const parent = row.forked_from_release_id;
  check(parent === undefined || (typeof parent === 'string' && releasePattern.test(parent)));
  return {
    id, sha256, org, project, ...(parent ? { parent } : {}),
    name: row.name || '(unnamed)', version: row.version || '(unversioned)', witWorld: world,
    reviewBlocked: !reviewable,
    status: 'Registry', origin: 'cloud', capabilities: reviewable ? capabilities : [],
    source: typeof row.wit_source === 'string' ? row.wit_source : '',
    summary: `${org}/${project} · ${row.visibility} · release ${id}${parent ? ` · from ${parent}` : ''}`,
  };
}

/** The public catalog can be empty. A broken live reply is never a seed catalog. */
export function catalog(value: unknown): Release[] {
  const rows = record(value).components;
  check(Array.isArray(rows));
  const entries = rows.map(release);
  check(new Set(entries.map(row => row.id)).size === entries.length);
  return entries;
}

export function disposition(value: unknown, selected: CatalogComponent, grants: string[]) {
  const row = record(value);
  check(row.digest === selected.sha256 && row.release_id === selected.id);
  check(digestPattern.test(text(row.receipt_sha256)) && 'output' in row);
  check(typeof row.fuel_used === 'number' && Number.isSafeInteger(row.fuel_used) && row.fuel_used >= 0);
  const missing = selected.capabilities.filter(c => !grants.includes(c));
  const denied = strings(row.denied_capabilities);
  check(denied.length === missing.length && missing.every(c => denied.includes(c)));
  const details = JSON.stringify(row, null, 2);
  switch (row.outcome) {
    case 'denied':
      check(row.ok === false && denied.length && row.fuel_used === 0);
      return { ok: false, code: 'DENIED', summary: `Not run. Missing: ${denied.join(', ')}`, details };
    case 'executed':
      check(row.ok === true && !denied.length && row.fuel_used > 0);
      return { ok: true, code: 'EXECUTED', summary: `Ran invoke-v1 · ${row.fuel_used} fuel`, details };
    case 'inspection_only':
      check(row.ok === true && !denied.length && row.fuel_used === 0);
      return { ok: true, code: 'INSPECTION ONLY', summary: 'Header checked. No code ran.', details };
    case 'failed':
      check(row.ok === false && !denied.length);
      return { ok: false, code: 'FAILED', summary: 'Component did not complete.', details };
    default: throw new RegistryError('Missing or unknown preview outcome.');
  }
}

export function registryOrigin(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new RegistryError('Enter a registry origin.'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new RegistryError('Use an HTTPS origin or HTTP loopback, without credentials, path or query.');
  }
  return url.origin;
}

async function hash(bytes: ArrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Bind credentials to the origin reviewed at Connect. Never follow redirects. */
export function registry(raw: string, token: string) {
  const origin = registryOrigin(raw);
  const lifetime = new AbortController();
  async function request(path: string, body?: unknown) {
    const response = await fetch(`${origin}/api/v1/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) throw new RegistryError(`${[401, 403].includes(response.status) ? 'Access denied' : 'Registry error'} (HTTP ${response.status}).`);
    return response;
  }
  async function json(path: string, body?: unknown) {
    const response = await request(path, body);
    try { return record(await response.json()); }
    catch { throw new RegistryError('Invalid registry JSON.'); }
  }
  return {
    origin, close: () => lifetime.abort(), authenticated: Boolean(token),
    async list(query = '') { return catalog(await json(`components?q=${encodeURIComponent(query)}`)); },
    async preview(selected: CatalogComponent, grants: string[]) {
      const reply = await json(`preview?release_id=${selected.id}`, {
        digest: selected.sha256, granted_capabilities: grants, input_json: {},
      });
      return disposition(reply, selected, grants);
    },
    async fork(selected: CatalogComponent, org: string, project: string) {
      const { component } = await json(`components/${selected.sha256}/fork?release_id=${selected.id}`, {
        target_org_slug: org, target_project_slug: project,
      });
      const copy = release(component);
      check(copy.sha256 === selected.sha256 && copy.id !== selected.id && copy.parent === selected.id);
      check(copy.org === org && copy.project === project);
      return copy;
    },
    async verify(selected: CatalogComponent) {
      const response = await request(`blobs/${selected.sha256}`);
      const bytes = await response.arrayBuffer();
      check(await hash(bytes) === selected.sha256);
      return bytes.byteLength;
    },
    async publish(file: File, org: string, project: string, name: string, version: string, world: string, requested: string[]) {
      if (!file.size || file.size > 1024 * 1024) throw new RegistryError('Select a Wasm file up to 1 MiB.');
      if (!canReview([org, project, name, version, world], requested)) {
        throw new RegistryError('Use nonblank labels up to 256 characters and at most 64 distinct capability IDs without whitespace.');
      }
      const bytes = await file.arrayBuffer();
      const digest = await hash(bytes);
      const view = new Uint8Array(bytes);
      let binary = '';
      for (let i = 0; i < view.length; i += 8192) binary += String.fromCharCode(...view.subarray(i, i + 8192));
      const { component } = await json('components', {
        org_slug: org, project_slug: project, name, version, wit_world: world,
        requested_capabilities: requested, wasm_base64: btoa(binary), expected_sha256: digest,
      });
      const added = release(component);
      check(added.sha256 === digest && added.org === org && added.project === project && added.name === name && added.version === version);
      check(added.witWorld === world && JSON.stringify(added.capabilities) === JSON.stringify(requested));
      return added;
    },
  };
}
