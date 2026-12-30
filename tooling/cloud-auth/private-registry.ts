import { createHash } from 'node:crypto';
import type { PrivateRelease, RegistryCommand, RegistryIntent, ReleasePin } from './contracts';

/** Operator binding. The desk never accepts a Registry URL, credential or destination from a client. */
export interface RegistryOptions {
  tenant: string; orgId: string; projectId: string;
  origin: string; token: string; registryOrgId: string; registryProjectId: string;
  /** Operator-attested completion of an independent restore, Unix milliseconds. */
  restoredAt?: number;
}
export class RegistryError extends Error {
  constructor(readonly status: 400 | 403 | 409 | 503) { super('Private Registry request failed'); }
}
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const label = (s: unknown) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(s);
const digest = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export const fields = (v: unknown, n: number): v is Record<string, unknown> => record(v) && Object.keys(v).length === n;
const pin = (p: unknown): p is ReleasePin => record(p) && typeof p.releaseId === 'string' && /^[a-f0-9]{32}$/.test(p.releaseId) && digest(p.digest);
const parent = (p: unknown) => fields(p, 2) && pin(p);
const world = (s: unknown) => typeof s === 'string' && /^[A-Za-z0-9:/_.@-]{1,128}$/.test(s);

export function intent(v: unknown, upload = false): v is RegistryIntent {
  if (!record(v)) return false;
  if (v.action === 'fetch') return !upload && fields(v, 3) && pin(v);
  return v.action === 'publish' && label(v.name) && label(v.version) && digest(v.digest) && world(v.world) &&
    (v.parent === undefined || parent(v.parent)) && (!upload || typeof v.wasmBase64 === 'string') &&
    fields(v, 5 + Number(upload) + Number(v.parent !== undefined));
}
export function command(v: unknown): v is RegistryCommand {
  if (!record(v)) return false;
  switch (v.action) {
    case 'list': return fields(v, 1);
    case 'withdraw': return fields(v, 3) && pin(v);
    case 'fork': return fields(v, 4) && label(v.name) && label(v.version) && parent(v.parent);
    case 'publish': return intent(v, true);
    case 'preview': case 'approve': return typeof v.userCode === 'string' && /^[A-F0-9]{12}$/.test(v.userCode) &&
      (v.action === 'preview' ? fields(v, 2) : fields(v, 3) && intent(v.intent));
    default: return false;
  }
}

export const maxComponentBytes = 512 * 1024;
async function bounded(response: Response, max: number) {
  if (!response.body) throw new RegistryError(503);
  const parts: Uint8Array[] = [];
  let length = 0;
  for await (const part of response.body) {
    if ((length += part.length) > max) throw new RegistryError(503);
    parts.push(part);
  }
  return Buffer.concat(parts);
}

type Operation = Exclude<RegistryCommand, { action: 'preview' | 'approve' }> | Extract<RegistryIntent, { action: 'fetch' }>;
// Bun resolves ambient proxies even for literal loopback. Refuse before dispatch;
// an empty fetch proxy setting does not reliably disable this behavior.
function directOnly() {
  // Direct lookup also catches values assigned after Bun initialized process.env.
  if (['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'BUN_VERBOSE_FETCH'].some(key => process.env[key] || process.env[key.toLowerCase()])) {
    throw Error('Start the private desk without proxy or verbose fetch settings');
  }
}

export function privateRegistry(config: RegistryOptions) {
  directOnly();
  const { origin, token, registryOrgId, registryProjectId } = config;
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || new URL(origin).origin !== origin ||
      !/^lc_[a-f0-9]{64}$/.test(token) || !/^org_[a-f0-9]{16}$/.test(registryOrgId) || !/^prj_[a-f0-9]{16}$/.test(registryProjectId) ||
      ![config.orgId, config.projectId].every(s => /^[a-f0-9-]{36}$/.test(s)) || !config.tenant) throw Error('Invalid private Registry binding');

  function release(row: Record<string, unknown>): PrivateRelease {
    const id = { releaseId: row.release_id, digest: row.digest };
    const source = { releaseId: row.forked_from_release_id, digest: row.forked_from_digest };
    if (row.org_id !== registryOrgId || row.project_id !== registryProjectId || row.visibility !== 'private') throw new RegistryError(403);
    const caps = row.requested_capabilities;
    if (!pin(id) || !Array.isArray(caps) || caps.length > 64 || caps.some(c => typeof c !== 'string' || !c || c.length > 256 || /\s/.test(c)) ||
        typeof row.name !== 'string' || !label(row.name) || typeof row.version !== 'string' || !label(row.version) ||
        typeof row.wit_world !== 'string' || !world(row.wit_world) || ((source.releaseId != null || source.digest != null) && !pin(source))) throw new RegistryError(503);
    return { ...id, name: row.name, version: row.version, world: row.wit_world, capabilities: caps, parent: pin(source) ? source : undefined };
  }

  return async (op: Operation, check: () => void, beforePublish?: () => Promise<void>) => {
    const signal = AbortSignal.timeout(30_000);
    async function request(path: string, body?: unknown) {
      directOnly();
      check(); // No asynchronous gap between the local authorization check and dispatch.
      const response = await fetch(`${origin}/api/v1/${path}`, { redirect: 'error', signal,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined });
      if (!response.ok) {
        await response.body?.cancel();
        throw new RegistryError(response.status === 409 ? 409 : response.status === 400 || response.status === 422 ? 400 :
          [401, 403, 404].includes(response.status) ? 403 : 503);
      }
      return response;
    }
    async function json(path: string, body?: unknown) {
      return JSON.parse((await bounded(await request(path, body), 4 * 1024 * 1024)).toString());
    }
    // Reject old writers (which silently ignore create_only), local fallback and administrator grants.
    const info = await json('orgs');
    const project = info.projects?.find((p: { id: string }) => p.id === registryProjectId);
    if (info.private_releases !== true || info.org?.id !== registryOrgId || project?.org_id !== registryOrgId ||
        project.visibility !== 'private' || !Array.isArray(info.scopes) || info.scopes.length !== 3 ||
        !['read', 'write', 'withdraw'].every(scope => info.scopes.includes(scope))) throw new RegistryError(503);
    const org = info.org.slug, slug = project.slug;
    const destination = { expected_project_id: registryProjectId, expected_visibility: 'private', create_only: true, require_component: true };
    const path = (p: ReleasePin, suffix = '') => `components/${p.digest}${suffix}?release_id=${p.releaseId}`;
    async function exact(p: ReleasePin) {
      const selected = release((await json(path(p))).component);
      if (selected.releaseId !== p.releaseId || selected.digest !== p.digest) throw new RegistryError(403);
      return selected;
    }
    if (op.action === 'list') {
      const query = new URLSearchParams({ org, project: slug });
      return { releases: (await json(`components?${query}`)).components.map(release) };
    }
    if (op.action === 'withdraw') {
      await exact(op);
      const result = await json(path(op, '/withdraw'), { expected_project_id: registryProjectId });
      if (result.withdrawn !== op.releaseId) throw new RegistryError(503);
      return {};
    }
    if (op.action === 'fetch') {
      await exact(op);
      const bytes = await bounded(await request(`blobs/${op.digest}`), maxComponentBytes);
      if (sha(bytes) !== op.digest) throw new RegistryError(503);
      // A different active release can retain the same bytes. Check this pin again.
      return { release: await exact(op), wasmBase64: bytes.toString('base64') };
    }
    const source = op.parent && await exact(op.parent);
    let result;
    if (op.action === 'fork') {
      result = await json(path(op.parent, '/fork'), { ...destination, target_org_slug: org, target_project_slug: slug,
        new_name: op.name, new_version: op.version });
    } else {
      if (source?.capabilities.length) throw new RegistryError(403);
      const bytes = Buffer.from(op.wasmBase64, 'base64');
      if (!bytes.length || bytes.length > maxComponentBytes || bytes.toString('base64') !== op.wasmBase64 || sha(bytes) !== op.digest) throw new RegistryError(400);
      // Project and optional parent resolution may have outlived the identity.
      if (beforePublish) await beforePublish();
      result = await json('components', { ...destination, org_slug: org, project_slug: slug, name: op.name, version: op.version,
        wit_world: op.world, wasm_base64: op.wasmBase64, expected_sha256: op.digest,
        forked_from_digest: source?.digest, forked_from_release_id: source?.releaseId });
    }
    const saved = release(result.component);
    if (saved.name !== op.name || saved.version !== op.version || saved.digest !== (op.action === 'fork' ? op.parent.digest : op.digest) ||
        saved.parent?.releaseId !== source?.releaseId || saved.parent?.digest !== source?.digest ||
        saved.world !== (op.action === 'fork' ? source?.world : op.world) ||
        JSON.stringify(saved.capabilities) !== JSON.stringify(source?.capabilities ?? [])) throw new RegistryError(503);
    return { release: saved };
  };
}
