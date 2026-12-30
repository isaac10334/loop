import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Identity, IdentityProvider, Invitation } from './contracts';
import type { DeskStore } from './desk';
import { type createGitHub, validRepository } from './github';

export interface GitHubOptions {
  binding: { tenant: string; orgId: string; projectId: string; repo: string; installationId: number; repositoryId: number };
  appId: string;
  webhookSecret: string;
  importRevision: ReturnType<typeof createGitHub>;
}
interface Session { invitation: Invitation; identity: Identity; context: string; expiresAt: number }
interface Approval { session: Session; version: number; revision: string; expiresAt: number }
interface Pending { userCode: string; revision: string; expiresAt: number; approved?: Approval }
const opaque = () => randomBytes(32).toString('base64url');
const status = (status: number) => new Response(null, { status });

// GitHub signs the bytes, not the event or delivery headers. Accept only negative
// transitions; neither an installation event nor a replay can grant access.
async function webhook(request: Request, desk: DeskStore, { appId, binding, webhookSecret }: GitHubOptions) {
  const delivery = request.headers.get('x-github-delivery');
  const signature = request.headers.get('x-hub-signature-256') ?? '';
  if (!delivery || !/^[\da-f-]{36}$/i.test(delivery) || !/^sha256=[\da-f]{64}$/.test(signature)) return status(403);
  const raw = Buffer.from(await request.arrayBuffer());
  if (!timingSafeEqual(createHmac('sha256', webhookSecret).update(raw).digest(), Buffer.from(signature.slice(7), 'hex'))) return status(403);
  const event = request.headers.get('x-github-event');
  const body = JSON.parse(raw.toString()) as { action?: string; installation?: { id: number; app_id: number }; repositories_removed?: {id: number}[] };
  if (body?.installation?.id !== binding.installationId) return status(403);
  if (!Number.isSafeInteger(body.installation.app_id)) return status(400);
  if (body.installation.app_id !== Number(appId)) return status(403);
  const revoked = (event === 'installation' && (body.action === 'deleted' || body.action === 'suspend')) ||
    (event === 'installation_repositories' && body.action === 'removed' && !!body.repositories_removed?.some(r => r.id === binding.repositoryId));
  if (!revoked) return status(204);
  desk.githubEvent(binding.installationId, delivery, createHash('sha256').update(raw).digest('hex'), revoked);
  return status(204);
}

export function pairing(options: GitHubOptions, desk: DeskStore, origin: string, provider: IdentityProvider,
  grants: ReadonlySet<Invitation>, sessions: Map<string, Session>, now: () => number) {
  const { binding: b } = options;
  if (typeof options.webhookSecret !== 'string' || options.webhookSecret.length < 32 ||
      typeof options.appId !== 'string' || !/^[1-9]\d*$/.test(options.appId) || !Number.isSafeInteger(Number(options.appId)) ||
      !validRepository(b) || typeof b.orgId !== 'string' || typeof b.projectId !== 'string') throw Error('Invalid GitHub configuration');
  const tenant = [...grants].find(grant => grant.tenant === b.tenant);
  if (!tenant) throw Error('Unknown GitHub tenant');
  desk.requireProject(tenant, b.orgId, b.projectId);
  const pending = new Map<string, Pending>();
  const tokens = new Map<string, Approval>();
  const consumed = new WeakSet<Approval>();
  const live = (s: Session) => s.expiresAt > now() && grants.has(s.invitation) && [...sessions.values()].includes(s);
  function eligible(s: Session) {
    if (!live(s) || s.invitation.tenant !== b.tenant || desk.revoked(b.installationId)) return;
    const view = desk.access(s.invitation, grants);
    if (view.status === 200) return view.organizations.find(org => org.id === b.orgId && org.role !== 'viewer' &&
      org.projects.some(p => p.id === b.projectId));
  }
  // Keep the final local checks synchronous with issuing a token or committing bytes.
  function valid(a: Approval) {
    return a.expiresAt > now() && eligible(a.session)?.version === a.version;
  }
  async function active(session: Session) {
    if (!live(session)) return false;
    if (await provider.active(session.identity)) return true;
    for (const [id, current] of sessions) if (current === session) sessions.delete(id);
    return false;
  }
  async function route(request: Request, path: string, session?: Session) {
    if (request.method !== 'POST') return status(405);
    if (path === '/api/github/webhook') return webhook(request, desk, options);
    if (request.headers.get('content-type') !== 'application/json') return status(400);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return status(400);
    const count = Object.keys(body).length;
    for (const [id, item] of pending) if (item.expiresAt <= now()) pending.delete(id);
    for (const [id, item] of tokens) if (item.expiresAt <= now()) tokens.delete(id);
    if (path === '/api/cli/preview' || path === '/api/cli/approve') {
      if (!session || request.headers.get('origin') !== origin || request.headers.get('x-loop-action') !== 'desk' ||
          request.headers.get('x-loop-context') !== session.context || body.orgId !== b.orgId || body.projectId !== b.projectId ||
          !Number.isSafeInteger(body.version) || !await active(session) || eligible(session)?.version !== body.version) return status(403);
      const item = [...pending.values()].find(p => p.userCode === body.userCode);
      if (!item || item.approved || item.expiresAt <= now()) return status(409);
      if (path === '/api/cli/preview') return Response.json({ repo: b.repo, revision: item.revision });
      if (count !== 6 || body.repo !== b.repo || body.revision !== item.revision) return status(403);
      item.approved = { session, version: body.version, revision: item.revision, expiresAt: Math.min(session.expiresAt, item.expiresAt) };
      return status(204);
    }
    if (request.headers.has('origin') || request.headers.has('cookie')) return status(403);
    if (path === '/api/cli/start') {
      if (count !== 2 || body.repo !== b.repo || typeof body.revision !== 'string' || !/^[a-f0-9]{40}$/.test(body.revision) || desk.revoked(b.installationId)) return status(403);
      if (pending.size + tokens.size >= 256) return status(429);
      const deviceCode = opaque(), userCode = randomBytes(6).toString('hex').toUpperCase();
      if ([...pending.values()].some(p => p.userCode === userCode)) return status(503);
      pending.set(deviceCode, { userCode, revision: body.revision, expiresAt: now() + 300_000 });
      return Response.json({ deviceCode, userCode });
    }
    if (path === '/api/cli/poll') {
      const item = pending.get(body.deviceCode);
      if (!item || count !== 1) return status(403);
      if (!item.approved) return status(202);
      pending.delete(body.deviceCode);
      if (!await active(item.approved.session) || !valid(item.approved)) return status(403);
      const token = opaque();
      tokens.set(token, item.approved);
      return Response.json({ token, tenant: b.tenant, orgId: b.orgId, projectId: b.projectId, expiresAt: item.approved.expiresAt });
    }
    const token = /^Bearer ([\w-]+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
    const grant = tokens.get(token);
    if (!grant) return status(401);
    if (path === '/api/cli/revoke') {
      tokens.delete(token);
      return status(204);
    }
    if (path !== '/api/cli/import' || count !== 2 || body.repo !== b.repo || body.revision !== grant.revision ||
        consumed.has(grant)) return status(403);
    consumed.add(grant); // Reserve before I/O; keep the handle revocable until commit.
    if (!await active(grant.session) || !valid(grant) || tokens.get(token) !== grant) return status(403);
    const pin = await options.importRevision(b, grant.revision);
    if (pin.repo !== b.repo || pin.revision !== grant.revision || !await active(grant.session) || !valid(grant) || tokens.get(token) !== grant) return status(403);
    desk.saveImport(grant.session.invitation, b.projectId, b.repositoryId, pin);
    return Response.json({ repo: b.repo, revision: pin.revision, tree: pin.tree });
  }
  return { route, selection: (session: Session) => eligible(session) ? { orgId: b.orgId, projectId: b.projectId } : undefined };
}
