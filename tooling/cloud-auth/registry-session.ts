import { createHash, randomBytes } from 'node:crypto';
import { maxChunkBytes } from './upload-store';
import { isDeepStrictEqual } from 'node:util';
import type { Identity, IdentityProvider, Invitation, RegistryCommand, RegistryIntent } from './contracts';
import type { DeskStore } from './desk';
import { command, fields, intent, maxComponentBytes, privateRegistry, RegistryError, type RegistryOptions } from './private-registry';

interface Session { identity: Identity; invitation: Invitation; expiresAt: number; context: string }
interface Approval { session: Session; version: number; intent: RegistryIntent; expiresAt: number }
interface Device { userCode: string; intent: RegistryIntent; expiresAt: number; approved?: Approval }
const opaque = () => randomBytes(32).toString('base64url');
const status = (status: number) => new Response(null, { status });

/** Separate from GitHub pairing: a code binds exactly one artifact operation, not an import or a standing grant. */
export function registrySession(options: RegistryOptions, desk: DeskStore, origin: string, provider: IdentityProvider,
  grants: ReadonlySet<Invitation>, sessions: Map<string, Session>, now: () => number) {
  const run = privateRegistry(options);
  const { tenant, orgId, projectId, registryOrgId, registryProjectId } = options;
  const binding = (version: number) => JSON.stringify([origin, orgId, projectId, options.origin, registryOrgId, registryProjectId, version]);
  const { restoredAt } = options;
  if (restoredAt !== undefined && (!Number.isSafeInteger(restoredAt) || restoredAt <= 0 || restoredAt > now())) {
    throw Error('Invalid restore time');
  }
  const pending = new Map<string, Device>();
  const tokens = new Map<string, Approval>();

  function access(s: Session) {
    if (s.expiresAt <= now() || !grants.has(s.invitation) || s.invitation.tenant !== tenant || ![...sessions.values()].includes(s)) return;
    const view = desk.access(s.invitation, grants);
    if (view.status === 200) return view.organizations.find(o => o.id === orgId && o.projects.some(p => p.id === projectId));
  }
  async function active(s: Session) {
    if (!await provider.active(s.identity)) {
      for (const [id, current] of sessions) if (current === s) sessions.delete(id);
      return false;
    }
    return true;
  }
  const allowed = (s: Session, version: number, action: string) => {
    const org = access(s);
    return !!org && org.version === version && (action === 'list' || org.role === 'owner' || (org.role === 'editor' && action !== 'withdraw'));
  };
  async function execute(s: Session, version: number, op: Exclude<RegistryCommand, {action:'preview'|'approve'}> | Extract<RegistryIntent, {action:'fetch'}>, expiresAt: number, staged = false) {
    const check = () => {
      if (expiresAt <= now() || !allowed(s, version, op.action)) throw new RegistryError(403);
    };
    let result: Response;
    try {
      check();
      const refresh = async () => {
        if (!await active(s)) throw new RegistryError(403);
        check();
      };
      if (staged && op.action === 'publish') {
        // A previous commit may have succeeded without a reply. Never attribute
        // another publisher's matching release to this request.
        const { releases } = await run({ action: 'list' }, check);
        await refresh();
        check();
        if (releases.some((r: {name: string; version: string}) => r.name === op.name && r.version === op.version)) {
          throw new RegistryError(409);
        }
      }
      const data = await run(op, check, staged ? refresh : undefined);
      await refresh();
      check();
      result = Response.json({ ...data, orgId, projectId, registryOrgId, registryProjectId });
    } catch (error) {
      result = status(error instanceof RegistryError ? error.status : 503);
    }
    if (result.status === 503 && op.action === 'fork' && allowed(s, version, 'fork')) {
      desk.saveFork(s.invitation, binding(version), op, now());
    }
    desk.registryAudit(s.invitation, projectId, op.action, result.status, 'digest' in op ? op.digest : op.action === 'fork' ? op.parent.digest : undefined);
    return result;
  }

  async function route(request: Request, path: string, session?: Session) {
    if (request.method !== 'POST') return status(405);
    if (request.headers.get('content-type') !== 'application/json') return status(400);
    const body = await request.json().catch(() => null);
    for (const [id, item] of pending) if (item.expiresAt <= now()) pending.delete(id);
    for (const [id, item] of tokens) if (item.expiresAt <= now()) tokens.delete(id);
    if (path === '/api/registry') {
      if (!session) return status(401);
      if (request.headers.get('origin') !== origin || request.headers.get('x-loop-action') !== 'desk' ||
          request.headers.get('x-loop-context') !== session.context || request.headers.has('authorization')) return status(403);
      if (!fields(body, 4) || typeof body.version !== 'number' || !Number.isSafeInteger(body.version)) return status(400);
      const { command: cmd, version } = body;
      if ((fields(cmd, 2) || fields(cmd, 4)) && (cmd.action === 'stage' || cmd.action === 'commit' || cmd.action === 'discard')) {
        const { intent: plan, action } = cmd;
        if (!intent(plan) || plan.action !== 'publish' || (cmd.action !== 'stage' && !fields(cmd, 2))) return status(400);
        const actor = session.invitation;
        const scope = JSON.stringify([binding(version), restoredAt]);
        const outcome = (response: Response) => {
          desk.registryAudit(actor, projectId, action, response.status, plan.digest);
          return response;
        };
        if (body.orgId !== orgId || body.projectId !== projectId || !await active(session) || !allowed(session, version, 'publish')) {
          return outcome(status(403));
        }
        try {
          if (cmd.action === 'discard') {
            desk.clearUpload(actor, scope, plan);
            return outcome(Response.json({}));
          }
          let chunk;
          if (fields(cmd, 4)) {
            const { offset, base64 } = cmd;
            if (typeof offset !== 'number' || typeof base64 !== 'string' || base64.length > Math.ceil(maxChunkBytes / 3) * 4) {
              return outcome(status(400));
            }
            const data = Buffer.from(base64, 'base64');
            if (data.toString('base64') !== base64) return outcome(status(400));
            chunk = { offset, data };
          }
          const bytes = desk.upload(actor, scope, plan, now(), chunk);
          const digest = createHash('sha256').update(bytes).digest('hex');
          if (cmd.action === 'stage') return outcome(Response.json({ offset: bytes.length, digest }));
          if (!bytes.length || digest !== plan.digest) return outcome(status(400));
          const reply = await execute(session, version, { ...plan, wasmBase64: bytes.toString('base64') }, session.expiresAt, true);
          // Keep uncertain outcomes resumable. Definitive refusals must not
          // consume the account's staging quota until expiry.
          if (reply.ok || reply.status === 400 || reply.status === 409) desk.clearUpload(actor, scope, plan);
          return reply;
        } catch (error) {
          return outcome(status(error instanceof RegistryError ? error.status : 503));
        }
      }
      if (fields(cmd, 2) && cmd.action === 'retry' && typeof cmd.id === 'string') {
        if (body.orgId !== orgId || body.projectId !== projectId || !await active(session) || !allowed(session, version, 'fork')) return status(403);
        const saved = desk.takeFork(session.invitation, binding(version), now(), cmd.id);
        if (!saved) return status(409);
        const fork = { action: 'fork', name: saved.name, version: saved.version, parent: saved.parent } as const;
        if (!command(fork)) return status(400);
        return execute(session, version, fork, session.expiresAt);
      }
      if (!command(cmd)) return status(400);
      if (body.orgId !== orgId || body.projectId !== projectId || !await active(session) || !allowed(session, version, cmd.action)) {
        desk.registryAudit(session.invitation, projectId, cmd.action, 403);
        return status(403);
      }
      if (cmd.action !== 'approve' && cmd.action !== 'preview') return execute(session, version, cmd, session.expiresAt);
      const item = [...pending.values()].find(p => p.userCode === cmd.userCode);
      if (!item || item.approved || item.expiresAt <= now()) return status(409);
      if (cmd.action === 'preview') return Response.json({ intent: item.intent });
      if (!isDeepStrictEqual(item.intent, cmd.intent)) return status(403);
      item.approved = { session, version, intent: item.intent, expiresAt: Math.min(session.expiresAt, item.expiresAt) };
      return Response.json({});
    }
    if (request.headers.has('origin') || request.headers.has('cookie')) return status(403);
    if (path === '/api/registry/start') {
      if (!fields(body, 3) || body.orgId !== orgId || body.projectId !== projectId || !intent(body.intent)) return status(403);
      if (pending.size + tokens.size >= 256) return status(429);
      const deviceCode = opaque(), userCode = randomBytes(6).toString('hex').toUpperCase();
      if ([...pending.values()].some(item => item.userCode === userCode)) return status(503);
      pending.set(deviceCode, { userCode, intent: body.intent, expiresAt: now() + 300_000 });
      return Response.json({ deviceCode, userCode });
    }
    if (path === '/api/registry/poll') {
      if (!fields(body, 1) || typeof body.deviceCode !== 'string') return status(400);
      const item = pending.get(body.deviceCode);
      if (!item) return status(403);
      if (!item.approved) return status(202);
      pending.delete(body.deviceCode);
      const a = item.approved;
      if (!await active(a.session) || !allowed(a.session, a.version, a.intent.action) || a.expiresAt <= now()) return status(403);
      const token = opaque();
      tokens.set(token, a);
      return Response.json({ token, orgId, projectId, expiresAt: a.expiresAt });
    }
    if (path !== '/api/registry/execute') return status(404);
    const token = /^Bearer ([\w-]+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
    const a = tokens.get(token);
    if (!a) return status(401);
    tokens.delete(token); // Single use, even on failed upload or identity verification.
    if (!await active(a.session)) return status(403);
    if (a.intent.action === 'fetch') return fields(body, 0) ? execute(a.session, a.version, a.intent, a.expiresAt) : status(400);
    if (!fields(body, 1) || typeof body.wasmBase64 !== 'string') return status(400);
    return execute(a.session, a.version, { ...a.intent, wasmBase64: body.wasmBase64 }, a.expiresAt);
  }
  function selection(s: Session) {
    const org = access(s);
    if (!org) return;
    return { orgId, projectId, maxBytes: maxComponentBytes, restoredAt,
      retries: org.role === 'viewer' ? [] : desk.forks(s.invitation, binding(org.version), now()) };
  }
  return { route, selection };
}
