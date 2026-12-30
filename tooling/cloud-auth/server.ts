import { registrySession } from './registry-session';
import type { RegistryOptions } from './private-registry';
import { randomBytes } from 'node:crypto';
import { retryId, type DeskCommand, type DeskView, type Identity, type IdentityProvider, type Invitation, type SessionView } from './contracts';
import { type DeskStore, parseCommand } from './desk';
import { pairing, type GitHubOptions } from './pairing';
import { bindDirectory, type NodeDirectory } from './node-directory';

const lifetime = 300_000;
const capacity = 1024;
const flowCookie = '__Host-loop-flow';
const sessionCookie = '__Host-loop-session';
const nonce = () => randomBytes(32).toString('base64url');

function cookie(request: Request, name: string) {
  const entries = (request.headers.get('cookie') ?? '').split(';').map(v => v.trim())
    .filter(v => v.startsWith(`${name}=`));
  return entries.length === 1 ? entries[0].slice(name.length + 1) : '';
}

function setCookie(response: Response, name: string, value: string, seconds = 0) {
  const sameSite = name === flowCookie ? 'Lax' : 'Strict';
  response.headers.append('Set-Cookie', `${name}=${value}; Path=/; Max-Age=${seconds}; Secure; HttpOnly; SameSite=${sameSite}`);
}

interface Flow { state: string; verifier: string; expiresAt: number; used: boolean; previous: string; review: string }
interface Session { identity: Identity; invitation: Invitation; expiresAt: number; context: string }
interface Options {
  origin: string;
  provider: IdentityProvider;
  invitations: Invitation[];
  now?: () => number;
  desk?: DeskStore;
  github?: GitHubOptions;
  registry?: RegistryOptions;
  directory?: NodeDirectory;
}

/** Restart drops all flows and sessions. Only the operator grants tenant sign-in. */
export function createAuth({ origin, provider, invitations, desk, github, registry, directory, now = Date.now }: Options) {
  const flows = new Map<string, Flow>();
  const sessions = new Map<string, Session>();
  const grants = new Set<Invitation>();
  const releases = registry && desk ? registrySession(registry, desk, origin, provider, grants, sessions, now) : undefined;
  const samePerson = (a: Invitation, b: Invitation | Identity) => a.issuer === b.issuer && a.subject === b.subject;

  function invite(entry: Invitation) {
    if (!entry.issuer || !entry.subject || !entry.organizationId || !entry.principal || !/^[\w-]+$/.test(entry.tenant)) {
      throw new Error('Incomplete invitation');
    }
    for (const grant of grants) {
      if (samePerson(grant, entry) !== (grant.principal === entry.principal) ||
          (grant.organizationId === entry.organizationId && grant.issuer === entry.issuer) !== (grant.tenant === entry.tenant) ||
          (grant.tenant === entry.tenant && grant.principal === entry.principal)) {
        throw new Error('Ambiguous invitation');
      }
    }
    grants.add({ ...entry });
  }
  invitations.forEach(invite);
  const cli = github && desk ? pairing(github, desk, origin, provider, grants, sessions, now) : undefined;
  const discover = directory && bindDirectory(directory, grants);

  function removeInvitation(tenant: string, principal: string) {
    for (const grant of grants) {
      if (grant.tenant === tenant && grant.principal === principal) grants.delete(grant);
    }
    for (const [key, { invitation }] of sessions) {
      if (!grants.has(invitation)) sessions.delete(key);
    }
  }

  function expire() {
    const time = now();
    for (const [key, flow] of flows) if (flow.expiresAt <= time) flows.delete(key);
    for (const [key, session] of sessions) if (session.expiresAt <= time) sessions.delete(key);
  }

  async function callback(request: Request, params: URLSearchParams) {
    const response = new Response(null, { status: 303, headers: { Location: '/?error=signin' } });
    const binding = cookie(request, flowCookie);
    const flow = flows.get(binding);
    if (!flow || flow.used || params.getAll('state').length !== 1 || flow.state !== params.get('state')) return response;
    flow.used = true; // Consume before any network I/O, including failed exchanges.
    setCookie(response, flowCookie, '');
    try {
      const code = params.get('code');
      if (!code || params.getAll('code').length !== 1 || params.has('error')) return response;
      const identity = await provider.exchange(code, flow.verifier);
      const invitation = [...grants].find(g => samePerson(g, identity) && g.organizationId === identity.organizationId);
      if (!invitation || !await provider.active(identity)) return response;
      const time = now();
      const expiresAt = Math.min(identity.expiresAt, time + lifetime);
      if (!(expiresAt > time) || flow.expiresAt <= time || !flows.has(binding) || !grants.has(invitation) ||
          sessions.size >= capacity) return response;
      // The Strict session cookie is absent on cross-site return. Rotate the start-time handle.
      sessions.delete(flow.previous);
      const id = nonce();
      sessions.set(id, { identity, invitation, expiresAt, context: nonce() });
      setCookie(response, sessionCookie, id, Math.ceil((expiresAt - time) / 1000));
      response.headers.set('Location', '/' + flow.review);
    } catch {
      // Do not echo provider diagnostics, codes, tokens or the callback URL.
    } finally {
      flows.delete(binding);
    }
    return response;
  }

  async function route(request: Request) {
    const url = new URL(request.url);
    if (url.origin !== origin) return new Response(null, { status: 403 });
    expire();
    const path = url.pathname;
    const id = cookie(request, sessionCookie);
    const session = sessions.get(id);
    if (releases && (path === '/api/registry' || path.startsWith('/api/registry/'))) return releases.route(request, path, session);
    if (cli && (path.startsWith('/api/cli/') || path === '/api/github/webhook')) return cli.route(request, path, session);
    if (request.method === 'POST' && (path === '/auth/start' || path === '/auth/logout')) {
      // Neither a cross-site form nor a sibling origin can supply both headers. No CORS.
      if (request.headers.get('origin') !== origin || request.headers.get('x-loop-action') !== path.slice(6)) {
        return new Response(null, { status: 403 });
      }
      flows.delete(cookie(request, flowCookie));
      if (path === '/auth/start') {
        const { url, state, codeVerifier } = await provider.start(`${origin}/auth/callback`);
        if (flows.size >= capacity) return new Response(null, { status: 503 });
        const binding = nonce();
        // Never accept a return URL. Carry only a review selector across the provider redirect.
        const selector = request.headers.get('x-loop-review') ?? '';
        const review = retryId.test(selector) ? `#retry=${selector}` : '';
        flows.set(binding, { state, verifier: codeVerifier, expiresAt: now() + lifetime, used: false, previous: session ? id : '', review });
        const response = Response.json({ url });
        setCookie(response, flowCookie, binding, lifetime / 1000);
        return response;
      }
      sessions.delete(id);
      let status = 204;
      try {
        if (session) await provider.revoke(session.identity);
      } catch {
        status = 502;
      }
      const response = new Response(null, { status });
      setCookie(response, sessionCookie, '');
      setCookie(response, flowCookie, '');
      return response;
    }
    const read = request.method === 'GET';
    if (read && path === '/auth/callback') return callback(request, url.searchParams);
    const tenant = /^\/api\/tenants\/([\w-]+)$/.exec(path)?.[1];
    const projectDesk = path === '/api/desk' ? desk : undefined;
    const listNodes = path === '/api/node-services' && !url.search && discover;
    if (!(read && (path === '/api/session' || tenant || listNodes)) && !(projectDesk && (read || request.method === 'POST'))) {
      return new Response(null, { status: 404 });
    }
    if (!session) return new Response(null, { status: 401 });
    let command: DeskCommand | undefined;
    if (!read) {
      if (request.headers.get('origin') !== origin || request.headers.get('x-loop-action') !== 'desk' ||
          request.headers.get('x-loop-context') !== session.context) return new Response(null, { status: 403 });
      if (request.headers.get('content-type') !== 'application/json') return new Response(null, { status: 400 });
      command = parseCommand(await request.json().catch(() => null));
      if (!command) return new Response(null, { status: 400 });
    }
    if (!await provider.active(session.identity) || sessions.get(id) !== session ||
        session.expiresAt <= now() || !grants.has(session.invitation)) {
      sessions.delete(id);
      return new Response(null, { status: 401 });
    }
    if (listNodes) return listNodes(session.invitation, now());
    const { principal, tenant: bound } = session.invitation;
    if (tenant && tenant !== bound) return new Response(null, { status: 403 });
    const view: SessionView = { principal, tenant: bound, expiresAt: session.expiresAt };
    if (!projectDesk) return Response.json(view);
    const result = projectDesk.access(session.invitation, grants, command);
    if (result.status !== 200) return new Response(null, { status: result.status });
    return Response.json({ ...view, context: session.context, organizations: result.organizations,
      events: projectDesk.recent(session.invitation),
      pairing: cli?.selection(session), registry: releases?.selection(session) } satisfies DeskView);
  }

  return {
    invite, removeInvitation,
    async fetch(request: Request) {
      const response = await route(request).catch(() => new Response(null, { status: 503 }));
      response.headers.set('Cache-Control', 'no-store');
      response.headers.set('Referrer-Policy', 'no-referrer');
      return response;
    },
  };
}
