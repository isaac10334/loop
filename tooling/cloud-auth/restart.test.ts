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
    const source = { repo: 'studio/sketch', revision: 'a'.repeat(40) };
    const open = () => createAuth({ origin, provider, invitations, desk, github: {
      binding: { tenant: 'red', orgId, projectId, installationId: 1, repositoryId: 2, repo: source.repo },
      webhookSecret: 'synthetic-only-not-for-production',
      async importRevision() { throw Error('unexpected import'); },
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
    const before = await login();
    async function approve() {
      const { deviceCode, userCode } = await (await post('/api/cli/start', source)).json() as { deviceCode: string; userCode: string };
      const approval = { ...source, userCode, orgId, projectId, version: saved.version };
      expect((await post('/api/cli/approve', approval, before.headers)).status).toBe(204);
      return { deviceCode };
    }
    const issued = await post('/api/cli/poll', await approve());
    const { token } = await issued.json() as { token: string };
    expect(token).toBeTruthy();
    const pending = await approve();

    // Leave authority and project version unchanged so only the restart invalidates these grants.
    restart();
    expect((await get('/api/desk', before.headers.cookie)).status).toBe(401);
    expect((await post('/api/cli/poll', pending)).status).toBe(403);
    expect((await post('/api/cli/import', source, { Authorization: `Bearer ${token}` })).status).toBe(401);
    const editor = await login();
    expect(editor.view.pairing).toEqual({ orgId, projectId });
    expect(editor.view.organizations).toEqual([{ ...saved, role: 'editor', members: [] }]);
    const command = { action: 'project', orgId, version: saved.version, name: 'Second' };
    const staleContext = { ...before.headers, cookie: editor.headers.cookie };
    expect((await post('/api/desk', command, staleContext)).status).toBe(403);
    const blue = await login('blue');
    expect(blue.view.organizations).toEqual([]);
    expect((await post('/api/desk', command, blue.headers)).status).toBe(403);
    const edited = await (await post('/api/desk', command, editor.headers)).json() as DeskView;
    const { projects, version: editedVersion } = edited.organizations[0];
    expect(projects).toContainEqual({ id: expect.any(String), name: command.name });

    const demoted = write({ action: 'role', ...target, version: editedVersion, role: 'viewer' });
    restart();
    const viewer = await login();
    expect(viewer.view.organizations).toEqual([{ ...demoted, projects, role: 'viewer', members: [] }]);
    expect(viewer.view.pairing).toBeUndefined();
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
