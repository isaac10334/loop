import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeskCommand, DeskView, IdentityProvider } from './contracts';
import { DeskStore } from './desk';
import { createAuth } from './server';

const origin = 'https://loop.test';
const owner = { issuer: 'https://identity.test', subject: 'user-a', organizationId: 'org-red', principal: 'alice', tenant: 'red' };
const member = { ...owner, subject: 'user-b', principal: 'bob' };
const other = { ...member, tenant: 'blue', organizationId: 'org-blue' };
const invitations = [owner, member, other];
const provider: IdentityProvider = {
  async start() { return { url: owner.issuer, state: 'test', codeVerifier: 'test' }; },
  async exchange(code) {
    if (code !== 'red' && code !== 'blue') throw Error('unknown tenant');
    const { issuer, subject, organizationId } = code === 'red' ? member : other;
    return { issuer, subject, organizationId, sessionId: crypto.randomUUID(), expiresAt: Date.now() + 600_000 };
  },
  async active() { return true; },
  async revoke() {},
};

function cookie(response: Response, name: string) {
  const pair = response.headers.getSetCookie().find(value => value.startsWith(`${name}=`))?.split(';')[0];
  if (!pair || pair === `${name}=`) throw Error(`missing ${name}`);
  return pair;
}

test('reopening restores project membership but not browser sessions, CLI approvals or issued tokens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-auth-'));
  const path = join(dir, 'desk.sqlite');
  let desk = new DeskStore(path);
  try {
    function write(command: DeskCommand) {
      const result = desk.access(owner, new Set(invitations), command);
      if (result.status !== 200) throw Error(`${command.action}: ${result.status}`);
      return result.organizations[0];
    }
    const { id: orgId, version } = write({ action: 'organization', name: 'Studio' });
    const target = { orgId, principal: member.principal };
    const invited = write({ action: 'invite', ...target, version });
    const promoted = write({ action: 'role', ...target, version: invited.version, role: 'editor' });
    const saved = write({ action: 'project', orgId, version: promoted.version, name: 'Sketch' });
    const projectId = saved.projects[0].id;
    const project = { orgId, projectId };
    const registryOrgId = 'org_' + 'a'.repeat(16), registryProjectId = 'prj_' + 'b'.repeat(16);
    const bytes = Buffer.from('0061736d0d000100', 'hex');
    const digest = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    const intent = { action: 'publish', name: 'sketch', version: '1', world: 'echo', digest };
    const calls: string[] = [];
    await using writer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
      const path = new URL(req.url).pathname;
      calls.push(`${req.method} ${path}`);
      if (path === '/api/v1/orgs') return Response.json({ private_releases: true, scopes: ['read', 'write', 'withdraw'],
        org: { id: registryOrgId, slug: 'studio' }, projects: [{ id: registryProjectId, org_id: registryOrgId, visibility: 'private', slug: 'sketch' }] });
      return Response.json({ component: { ...intent, wit_world: intent.world, requested_capabilities: [], release_id: '1'.repeat(32),
        org_id: registryOrgId, project_id: registryProjectId, visibility: 'private' } });
    } });
    const open = () => createAuth({ origin, provider, invitations, desk, registry: {
      ...project, tenant: 'red', origin: writer.url.origin, registryOrgId, registryProjectId, token: 'lc_' + 'a'.repeat(64),
    } });
    let auth = open();
    function restart() {
      desk.close();
      desk = new DeskStore(path);
      auth = open();
    }
    const get = (path: string, cookie: string) => auth.fetch(new Request(origin + path, { headers: { cookie } }));
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) => auth.fetch(new Request(origin + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    }));
    async function login(tenant = 'red') {
      const start = await post('/auth/start', {}, { Origin: origin, 'X-Loop-Action': 'start' });
      const callback = await get(`/auth/callback?state=test&code=${tenant}`, cookie(start, '__Host-loop-flow'));
      const session = cookie(callback, '__Host-loop-session');
      const view = await (await get('/api/desk', session)).json() as DeskView;
      expect(view).toMatchObject({ tenant, principal: member.principal });
      return { view, headers: { cookie: session, Origin: origin, 'X-Loop-Action': 'desk', 'X-Loop-Context': view.context } };
    }
    async function approve(headers: Record<string, string>, version = saved.version, status = 200) {
      const { deviceCode, userCode } = await (await post('/api/registry/start', { ...project, intent })).json();
      const command = { action: 'approve', userCode, intent };
      expect((await post('/api/registry', { ...project, version, command }, headers)).status).toBe(status);
      return { deviceCode };
    }
    async function issue(headers: Record<string, string>) {
      const grant = await post('/api/registry/poll', await approve(headers));
      expect(grant.status).toBe(200);
      const { token } = await grant.json();
      expect(token).toBeTruthy();
      return token;
    }
    const execute = (token: string) => post('/api/registry/execute', { wasmBase64: bytes.toString('base64') }, { Authorization: `Bearer ${token}` });
    const before = await login();
    const token = await issue(before.headers);
    const pending = await approve(before.headers);

    // Leave authority and project version unchanged so only the restart invalidates these grants.
    restart();
    expect((await get('/api/desk', before.headers.cookie)).status).toBe(401);
    expect((await post('/api/registry/poll', pending)).status).toBe(403);
    expect((await execute(token)).status).toBe(401);
    expect(calls).toEqual([]);
    const editor = await login();
    expect(editor.view.registry).toMatchObject(project);
    expect(editor.view.organizations).toEqual([{ ...saved, role: 'editor', members: [] }]);
    const command = { action: 'project', orgId, version: saved.version, name: 'Second' };
    const staleContext = { ...before.headers, cookie: editor.headers.cookie };
    expect((await post('/api/desk', command, staleContext)).status).toBe(403);
    const blue = await login('blue');
    expect(blue.view.organizations).toEqual([]);
    expect(blue.view.registry).toBeUndefined();
    await approve(blue.headers, saved.version, 403);
    expect(calls).toEqual([]);
    expect((await execute(await issue(editor.headers))).status).toBe(200);
    expect(calls.splice(0)).toEqual(['GET /api/v1/orgs', 'POST /api/v1/components']);
    expect((await post('/api/desk', command, blue.headers)).status).toBe(403);
    const edited = await (await post('/api/desk', command, editor.headers)).json() as DeskView;
    const { projects, version: editedVersion } = edited.organizations[0];
    expect(projects).toContainEqual({ id: expect.any(String), name: command.name });

    const demoted = write({ action: 'role', ...target, version: editedVersion, role: 'viewer' });
    restart();
    const viewer = await login();
    expect(viewer.view.organizations).toEqual([{ ...demoted, projects, role: 'viewer', members: [] }]);
    expect(viewer.view.registry).toMatchObject(project);
    await approve(viewer.headers, demoted.version, 403);
    expect(calls).toEqual([]);
    expect((await post('/api/desk', { ...command, name: 'Denied', version: demoted.version }, viewer.headers)).status).toBe(403);
    const removed = write({ action: 'remove', ...target, version: demoted.version });
    restart();
    expect((await login()).view.organizations).toEqual([]);
    expect(desk.access(owner, new Set(invitations))).toEqual({ status: 200, organizations: [{ ...removed, projects }] });
  } finally {
    desk.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
