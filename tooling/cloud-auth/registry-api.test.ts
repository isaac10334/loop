import { expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { DeskStore } from './desk';
import { createAuth } from './server';
import { transferRelease } from './registry-ui';
import type { DeskCommand, IdentityProvider, Invitation, RegistryIntent } from './contracts';

const origin = 'https://desk.test';
const releaseId = '1'.repeat(32);
const bytes = Buffer.from('0061736d0d000100', 'hex');
const digest = createHash('sha256').update(bytes).digest('hex');
const fetchPin = { action: 'fetch', digest, releaseId } as const;
const publish = { action: 'publish', name: 'demo', version: '1.0', world: 'echo', digest } as const;

function fixture() {
  const desk = new DeskStore(':memory:');
  const invitations: Invitation[] = ['owner', 'viewer', 'foreign'].map(principal => {
    const tenant = principal === 'foreign' ? 'other' : 'studio';
    return { issuer: 'https://issuer.test', subject: principal, principal, organizationId: tenant, tenant };
  });
  function change(cmd: DeskCommand) {
    const view = desk.access(invitations[0], new Set(invitations), cmd);
    if (view.status !== 200) throw Error('Invalid fixture');
    return view.organizations[0];
  }
  const { id: orgId, version } = change({ action: 'organization', name: 'Studio' });
  const projectId = change({ action: 'project', orgId, version, name: 'Project' }).projects[0].id;
  const org = change({ action: 'invite', orgId, version: version + 1, principal: 'viewer' });
  const target = { orgId, projectId };
  const token = `lc_${randomBytes(32).toString('hex')}`;
  const registryOrgId = 'org_' + 'a'.repeat(16), registryProjectId = 'prj_' + 'b'.repeat(16);
  const component = { org_id: registryOrgId, project_id: registryProjectId, release_id: releaseId, visibility: 'private',
    digest, wit_world: 'echo', requested_capabilities: [], name: 'demo', version: '1.0' };
  const state = { live: true, scopes: ['read', 'write', 'withdraw'], managed: true, writes: 0, reads: 0, hidden: false,
    corrupt: false, forked: false, lostResponse: false, onInfo() {}, onPin() {}, onBytes() {}, onList() {} };
  const registry = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.headers.get('authorization') !== `Bearer ${token}` || req.headers.has('cookie')) return new Response(null, {status:401});
    const path = new URL(req.url).pathname;
    if (path === '/api/v1/orgs') {
      state.onInfo();
      return Response.json({ scopes: state.scopes, private_releases: state.managed, org: { id: registryOrgId, slug: 'studio' },
        projects: [{ id: registryProjectId, org_id: registryOrgId, visibility: 'private', slug: 'default' }] });
    }
    if (path === '/api/v1/components') {
      if (req.method === 'GET') {
        state.onList();
        return Response.json({ components: state.writes ? [component] : [] });
      }
      state.writes++;
      if (state.lostResponse) return new Response(null, { status: 503 });
      return Response.json({ component }, {status:201});
    }
    if (path === `/api/v1/components/${digest}/fork` && new URL(req.url).search === `?release_id=${releaseId}`) {
      const input = await req.json();
      if (!input.create_only || input.expected_project_id !== registryProjectId || input.new_name !== 'branch' || input.new_version !== '2') {
        return new Response(null, { status: 400 });
      }
      if (state.forked) return new Response(null, { status: 409 });
      state.writes++;
      state.forked = true;
      if (state.lostResponse) return new Response(null, { status: 503 });
      return Response.json({ component: { ...component, release_id: '3'.repeat(32), name: input.new_name, version: input.new_version,
        forked_from_digest: digest, forked_from_release_id: releaseId } });
    }
    if (path === `/api/v1/components/${digest}/withdraw` && req.method === 'POST') {
      state.writes++;
      return Response.json({ withdrawn: releaseId });
    }
    if (path === `/api/v1/components/${digest}` && !state.hidden && new URL(req.url).search === `?release_id=${releaseId}`) {
      state.onPin();
      return Response.json({ component });
    }
    if (path === `/api/v1/blobs/${digest}`) { state.reads++; state.onBytes(); return new Response(state.corrupt ? 'damaged' : bytes); }
    return new Response(null, {status:403});
  } });
  const provider: IdentityProvider = {
    async start() { return { url: origin, state: 'ok', codeVerifier: 'proof' }; },
    async exchange(code) {
      return { ...invitations.find(g => g.subject === code)!, sessionId: crypto.randomUUID(), expiresAt: Date.now() + 300_000 };
    },
    async active() { return state.live; }, async revoke() {},
  };
  const bind = (writer: string) => createAuth({ desk, provider, invitations, origin, registry: { ...target, tenant: 'studio', origin: writer,
    token, registryOrgId, registryProjectId } });
  let auth = bind(registry.url.origin);
  const get = (path: string, cookie: string) => auth.fetch(new Request(origin + path, { headers: { cookie } }));
  const post = (path: string, body: unknown, headers: Record<string,string> = {}) => auth.fetch(new Request(origin + path,
    { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } }));
  async function login(code = 'owner') {
    const start = await post('/auth/start', {}, { origin, 'x-loop-action': 'start' });
    const cookie = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`__Host-loop-${name}=`))!.split(';')[0];
    const session = cookie(await get('/auth/callback?state=ok&code=' + code, cookie(start, 'flow')), 'session');
    const view = await (await get('/api/desk', session)).json();
    expect(JSON.stringify(view)).not.toContain(token);
    const send = (command: unknown, headers = {}) => post('/api/registry', { ...target, version: org.version, command },
      { cookie: session, origin, 'x-loop-action': 'desk', 'x-loop-context': view.context, ...headers });
    async function pair(intent: RegistryIntent) {
      const { userCode, deviceCode } = await (await post('/api/registry/start', { ...target, intent })).json();
      expect((await send({ action: 'preview', userCode })).status).toBe(200);
      expect((await send({ action: 'approve', userCode, intent: { ...intent, digest: 'a'.repeat(64) } })).status).toBe(403);
      expect((await send({ action: 'approve', userCode, intent })).status).toBe(200);
      const grant = await (await post('/api/registry/poll', { deviceCode })).json();
      expect((await post('/api/registry/poll', { deviceCode })).status).toBe(403);
      return (body = {}) => post('/api/registry/execute', body, { authorization: `Bearer ${grant.token}` });
    }
    return { send, pair, view, logout: () => post('/auth/logout', {}, { cookie: session, origin, 'x-loop-action': 'logout' }) };
  }
  return { login, component, state, restart: () => { auth = bind(registry.url.origin); },
    rebind: (writer: string) => { auth = bind(writer); }, revoke: () => auth.removeInvitation('studio', 'owner'),
    [Symbol.dispose]() { void registry.stop(true); desk.close(); } };
}

const fork = { action: 'fork', name: 'branch', version: '2', parent: { digest, releaseId } };
test('a failed fork can be reviewed from a second session, not rewritten or replayed by another tab', async () => {
  using f = fixture();
  const first = await f.login();
  f.state.managed = false;
  expect((await first.send(fork)).status).toBe(503);
  f.state.managed = true;
  const second = await f.login();
  const { registry, events } = second.view;
  expect(registry.maxBytes).toBe(524288);
  expect(registry.restoredAt).toBeUndefined();
  expect(registry.retries).toEqual([{ parent: fork.parent, name: fork.name, version: fork.version,
    at: expect.any(Number), id: expect.any(String) }]);
  expect(events[0]).toEqual({ action: 'registry-fork', status: 503, at: expect.any(Number) });
  const retry = { action: 'retry', id: registry.retries[0].id };
  for (const principal of ['foreign', 'viewer']) {
    const other = await f.login(principal);
    expect(other.view.registry?.retries ?? []).toEqual([]);
    expect(other.view.events).toEqual([]);
    expect((await other.send(retry)).status).toBe(403);
  }
  expect((await second.send({ ...retry, name: 'other' })).status).toBe(400);
  expect((await second.send(retry, { 'x-loop-context': 'old' })).status).toBe(403);
  const results = await Promise.all([first.send(retry), second.send(retry)]);
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  expect(f.state.writes).toBe(1);
  expect((await f.login()).view.registry.retries).toEqual([]);
});

test('a retry cannot follow the project to a different Registry origin', async () => {
  using f = fixture();
  f.state.managed = false;
  expect((await (await f.login()).send(fork)).status).toBe(503);
  const { id } = (await f.login()).view.registry.retries[0];
  let requests = 0;
  const other = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { requests++; return new Response(null, { status: 503 }); } });
  try {
    f.rebind(other.url.origin);
    const user = await f.login();
    expect(user.view.registry.retries).toEqual([]);
    expect((await user.send({ action: 'retry', id })).status).toBe(409);
    expect(requests).toBe(0);
  } finally { await other.stop(true); }
});

test('a lost commit response cannot overwrite or duplicate the original fork', async () => {
  using f = fixture();
  const owner = await f.login();
  f.state.lostResponse = true;
  expect((await owner.send(fork)).status).toBe(503);
  const { id } = (await f.login()).view.registry.retries[0];
  expect((await owner.send({ action: 'retry', id })).status).toBe(409);
  expect(f.state.writes).toBe(1);
  expect((await f.login()).view.registry.retries).toEqual([]);
});

const upload = { wasmBase64: bytes.toString('base64') };
for (const action of ['fork', 'retry', 'withdraw', 'publish', 'CLI publish'] as const) {
  test(`provider revocation during Registry lookup stops ${action} before dispatch`, async () => {
    using f = fixture();
    const owner = await f.login();
    let send: () => Promise<Response>;
    if (action === 'retry') {
      f.state.managed = false;
      expect((await owner.send(fork)).status).toBe(503);
      f.state.managed = true;
      const { id } = (await f.login()).view.registry.retries[0];
      send = () => owner.send({ action, id });
    } else if (action === 'CLI publish') {
      const execute = await owner.pair(publish);
      send = () => execute(upload);
    } else {
      const command = action === 'fork' ? fork : action === 'withdraw' ? { action, digest, releaseId } : { ...publish, ...upload };
      send = () => owner.send(command);
    }
    const revoke = () => { f.state.live = false; };
    if (action === 'publish' || action === 'CLI publish') f.state.onInfo = revoke;
    else f.state.onPin = revoke;
    expect((await send()).status).toBe(403);
    expect(f.state.live).toBe(false);
    expect(f.state.writes).toBe(0);
  });
}

test('project, CSRF and role gates precede Registry access, including known pins', async () => {
  using f = fixture();
  const foreign = await f.login('foreign');
  expect(foreign.view.registry).toBeUndefined();
  const viewer = await f.login('viewer');
  const owner = await f.login();
  for (const user of [foreign, viewer]) expect((await user.send({ ...publish, ...upload })).status).toBe(403);
  for (const headers of [{ origin: 'https://elsewhere.test' }, { 'x-loop-context': 'stale' }]) {
    expect((await owner.send({ ...publish, ...upload }, headers)).status).toBe(403);
  }
  expect((await owner.send({ ...publish, ...upload, visibility: 'public' })).status).toBe(400);
  f.state.managed = false;
  expect((await owner.send({ ...publish, ...upload })).status).toBe(503);
  f.state.managed = true;
  f.state.scopes.push('admin');
  expect((await owner.send({ ...publish, ...upload })).status).toBe(503);
  expect(f.state.writes).toBe(0);
});

test('browser resumes after desk restart, reconciles an uncertain commit and fetches the same CLI pin', async () => {
  using f = fixture();
  const first = await f.login();
  const stage = { action: 'stage', intent: publish };
  const commit = { action: 'commit', intent: publish };
  const chunk = { ...stage, offset: 0, base64: bytes.subarray(0, 3).toString('base64') };
  for (const principal of ['viewer', 'foreign']) {
    const other = await f.login(principal);
    for (const cmd of [stage, chunk, commit, { ...stage, action: 'discard' }]) expect((await other.send(cmd)).status).toBe(403);
  }
  expect((await first.send(chunk)).status).toBe(200);
  expect((await first.send(commit)).status).toBe(400);
  expect((await first.send({ ...chunk, base64: 'AA' })).status).toBe(400);
  expect(f.state.writes).toBe(0);
  f.restart();
  expect((await first.send(stage)).status).toBe(401);
  const next = await f.login();
  const body = { orgId: 'desk', projectId: 'project', version: 1, command: { ...publish, ...upload } };
  const sent: unknown[] = [];
  const resume = () => transferRelease(body, payload => {
    const { command } = payload as typeof body;
    sent.push(command);
    return next.send(command);
  });
  f.state.lostResponse = true;
  expect((await resume()).status).toBe(503);
  expect(sent).toEqual([stage, { ...stage, offset: 3, base64: bytes.subarray(3).toString('base64') }, commit]);
  f.state.lostResponse = false;
  expect((await resume()).status).toBe(409);
  expect(f.state.writes).toBe(1);
  const view = (await f.login()).view;
  expect(view.events[0]).toMatchObject({ action: 'registry-publish', status: 409 });
  const received = await (await (await next.pair(fetchPin))()).json();
  expect(received.release).toMatchObject({ releaseId, digest });
  expect(received.wasmBase64).toBe(upload.wasmBase64);
});

test('commit consumes verified staging and checks current access on every request', async () => {
  using f = fixture();
  const owner = await f.login();
  const stage = { action: 'stage', intent: publish };
  const chunk = { ...stage, offset: 0, base64: upload.wasmBase64 };
  expect((await owner.send(chunk)).status).toBe(200);
  expect((await owner.send({ action: 'commit', intent: publish })).status).toBe(200);
  expect((await (await owner.send(stage)).json()).offset).toBe(0);
  expect((await owner.send(chunk)).status).toBe(200);
  f.revoke();
  expect((await owner.send({ action: 'commit', intent: publish })).ok).toBe(false);
  expect(f.state.writes).toBe(1);
});

test('revocation during reconciliation or final project lookup stops dispatch', async () => {
  for (const duringList of [true, false]) {
    using f = fixture();
    const owner = await f.login();
    await owner.send({ action: 'stage', intent: publish, offset: 0, base64: upload.wasmBase64 });
    f.state.onList = () => {
      if (duringList) f.state.live = false;
      else f.state.onInfo = () => { f.state.live = false; };
    };
    expect((await owner.send({ action: 'commit', intent: publish })).status).toBe(403);
    expect(f.state.writes).toBe(0);
  }
});

test('three occupied versions leave room to stage a different release', async () => {
  using f = fixture();
  const owner = await f.login();
  f.state.writes = 1;
  for (const version of ['1', '2', '3', '4']) {
    const intent = { ...publish, version };
    f.component.version = version;
    if (version === '4') f.state.writes = 0; // No previous release for the new label.
    expect((await owner.send({ action: 'stage', intent, offset: 0, base64: upload.wasmBase64 })).status).toBe(200);
    expect((await owner.send({ action: 'commit', intent })).status).toBe(version === '4' ? 200 : 409);
  }
  expect(f.state.writes).toBe(1);
});

test('CLI approval binds bytes and consumes one request before any upstream I/O', async () => {
  using f = fixture();
  const owner = await f.login();
  const bad = await owner.pair(publish);
  expect((await bad({ wasmBase64: 'AQ==' })).status).toBe(400);
  expect((await bad(upload)).status).toBe(401);
  const grant = await owner.pair(publish);
  const results = await Promise.all([grant(upload), grant(upload)]);
  expect(results.map(r => r.status).sort()).toEqual([200, 401]);
  expect(f.state.writes).toBe(1);
  const next = await owner.pair(publish);
  await owner.logout();
  expect((await next(upload)).status).toBe(403);
  expect(f.state.writes).toBe(1);
});

test('an ambient proxy cannot receive the service bearer, including after startup', async () => {
  // Bun caches proxy settings beyond deleting process.env entries. Isolate the mutation.
  let forwarded = 0;
  const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { forwarded++; return new Response(null, { status: 403 }); } });
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '-e', `
      import { privateRegistry } from './private-registry.ts';
      const config = { origin: '${proxy.url.origin}', orgId: crypto.randomUUID(), projectId: crypto.randomUUID(), tenant: 'fixture',
        token: 'lc_' + 'a'.repeat(64), registryOrgId: 'org_' + 'a'.repeat(16), registryProjectId: 'prj_' + 'b'.repeat(16) };
      const run = privateRegistry(config);
      process.env.HTTP_PROXY = '${proxy.url.origin}';
      for (const check of [() => privateRegistry(config), () => run({action:'list'}, () => {}, async () => {})]) {
        try { await check(); process.exit(1); } catch (error) { if (!error.message.includes('without proxy')) throw error; }
      }
    `], { cwd: import.meta.dir, stdout: 'ignore', stderr: 'inherit' });
    expect(await child.exited).toBe(0);
    expect(forwarded).toBe(0);
  } finally { await proxy.stop(true); }
});

test('deny a changed grant between project resolution and write', async () => {
  using f = fixture();
  const owner = await f.login();
  f.state.onInfo = f.revoke;
  expect((await owner.send({ ...publish, ...upload })).status).toBe(403);
  expect(f.state.writes).toBe(0);
});

test('exact reads fail closed across project substitution, corruption and withdrawal during download', async () => {
  using f = fixture();
  const owner = await f.login();
  const original = f.component.project_id;
  f.component.project_id = 'prj_' + 'c'.repeat(16);
  expect((await (await owner.pair(fetchPin))()).status).toBe(403);
  expect(f.state.reads).toBe(0);
  f.component.project_id = original;
  f.state.corrupt = true;
  expect((await (await owner.pair(fetchPin))()).status).toBe(503);
  f.state.corrupt = false;
  f.state.onBytes = () => { f.state.hidden = true; };
  expect((await (await owner.pair(fetchPin))()).status).toBe(403);
  expect(f.state.reads).toBe(2);
});
