import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHmac } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeskCommand, DeskView, IdentityProvider, Invitation } from './contracts';
import { DeskStore } from './desk';
import { createAuth } from './server';

const origin = 'https://loop.test';
const source = { repo: 'studio/sketch', revision: 'a'.repeat(40) };
const tree = 'b'.repeat(40);
const files = [{ path: 'README.md', sha: 'ce013625030ba8dba906f756967f9e9ca394464a', content: 'aGVsbG8K' }];
const webhookSecret = 'local-test-webhook-secret-not-for-production';
const invitation = (principal: string, tenant = 'red'): Invitation => ({
  issuer: 'https://identity.test', subject: `user-${principal}`, organizationId: `org-${tenant}`, principal, tenant,
});

function cookie(response: Response, name: string) {
  const pair = response.headers.getSetCookie().find(value => value.startsWith(`${name}=`))?.split(';')[0];
  if (!pair || pair === `${name}=`) throw new Error(`missing ${name}`);
  return pair;
}

function denied(response: Response) {
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(response.status).toBeLessThan(500);
}

function fixture(path?: string) {
  const alice = invitation('alice');
  const invitations = [alice, invitation('bob'), invitation('bob', 'blue')];
  const provider: IdentityProvider = {
    async start() { return { url: 'https://identity.test/?state=test', state: 'test', codeVerifier: 'test' }; },
    async exchange(code) {
      const account = invitations.find(entry => `${entry.tenant}-${entry.principal}` === code);
      if (!account) throw new Error('unknown account');
      const { issuer, subject, organizationId } = account;
      return { issuer, subject, organizationId, sessionId: crypto.randomUUID(), expiresAt: Date.now() + 600_000 };
    },
    async active() { return true; },
    async revoke() {},
  };
  const desk = path ? new DeskStore(path, { environment: 'staging', bootstrap: true }) : new DeskStore(':memory:');
  function owner(command: DeskCommand) {
    const result = desk.access(alice, new Set(invitations), command);
    if (result.status !== 200) throw new Error(`desk setup failed: ${result.status}`);
    return result.organizations[0];
  }
  const org = owner({ action: 'organization', name: 'Studio' });
  const orgId = org.id;
  const project = owner({ action: 'project', orgId, version: org.version, name: 'Sketch' });
  const projectId = project.projects[0].id;
  const invited = owner({ action: 'invite', orgId, version: project.version, principal: 'bob' });
  const { version } = owner({ action: 'role', orgId, version: invited.version, principal: 'bob', role: 'editor' });
  const binding = { tenant: 'red', orgId, projectId, installationId: 123, repositoryId: 456, repo: source.repo };
  const imports: unknown[] = [];
  const hooks = { async duringImport() {}, provider };
  const connect = (desk: DeskStore) => createAuth({ origin, provider, invitations, desk, github: {
    appId: '987', binding, webhookSecret,
    async importRevision(target, revision) {
      imports.push({ target, revision });
      await hooks.duringImport();
      return { repo: target.repo, revision, tree, files };
    },
  } });
  const auth = connect(desk);
  const request = (path: string, init: RequestInit) => auth.fetch(new Request(origin + path, init));
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  async function login(tenant = 'red') {
    const start = await request('/auth/start', { method: 'POST', headers: { Origin: origin, 'X-Loop-Action': 'start' } });
    const callback = await request(`/auth/callback?state=test&code=${tenant}-bob`, {
      headers: { cookie: cookie(start, '__Host-loop-flow') },
    });
    const session = cookie(callback, '__Host-loop-session');
    const desk = await request('/api/desk', { headers: { cookie: session } });
    expect(desk.status).toBe(200);
    const { context } = await desk.json() as DeskView;
    return {
      approve: (userCode: string, selection = source, contextHeader = context) => post('/api/cli/approve',
        { orgId, projectId, version, userCode, ...selection },
        { cookie: session, Origin: origin, 'X-Loop-Action': 'desk', 'X-Loop-Context': contextHeader }),
      logout: () => post('/auth/logout', {}, { cookie: session, Origin: origin, 'X-Loop-Action': 'logout' }),
    };
  }
  async function start() {
    const response = await post('/api/cli/start', source);
    expect(response.status).toBe(200);
    const codes = await response.json() as { deviceCode: string; userCode: string };
    expect(codes.deviceCode).toBeTruthy();
    expect(codes.userCode).toBeTruthy();
    expect(codes.deviceCode).not.toBe(codes.userCode);
    return codes;
  }
  const poll = (deviceCode: string) => post('/api/cli/poll', { deviceCode });
  async function redeem(deviceCode: string) {
    const response = await poll(deviceCode);
    expect(response.status).toBe(200);
    const grant = await response.json() as { token: string; expiresAt: number };
    expect(grant).toMatchObject({ tenant: 'red', orgId, projectId });
    expect(grant.expiresAt).toBeGreaterThan(Date.now());
    expect(grant.token).toBeTruthy();
    const headers = { Authorization: `Bearer ${grant.token}` };
    return {
      token: grant.token,
      load: (selection = source) => post('/api/cli/import', selection, headers),
      revoke: () => post('/api/cli/revoke', {}, headers),
    };
  }
  async function pair() {
    const browser = await login();
    const { deviceCode, userCode } = await start();
    expect((await browser.approve(userCode)).status).toBe(204);
    return { ...browser, ...await redeem(deviceCode) };
  }
  const delivery = crypto.randomUUID();
  function webhook(event: string, payload: object, secret = webhookSecret, appId = 987) {
    const body = { ...payload, installation: { id: binding.installationId, app_id: appId } };
    const signature = createHmac('sha256', secret).update(JSON.stringify(body)).digest('hex');
    return post('/api/github/webhook', body, { 'X-GitHub-Event': event, 'X-GitHub-Delivery': delivery,
      'X-Hub-Signature-256': `sha256=${signature}` });
  }
  const deletion = (secret = webhookSecret, event = 'installation') => webhook(event, { action: 'deleted' }, secret);
  const remove = () => owner({ action: 'remove', orgId, version, principal: 'bob' });
  return {
    login, start, poll, redeem, pair, imports, hooks, remove, deletion, webhook, binding, connect, invitations,
    [Symbol.dispose]() { desk.close(); },
  };
}

test('pairing refuses a missing project or a binding outside the invited tenant', () => {
  using f = fixture();
  const empty = new DeskStore(':memory:');
  try {
    expect(() => f.connect(empty)).toThrow('Missing bound desk project');
    f.binding.tenant = 'unknown';
    expect(() => f.connect(empty)).toThrow('Unknown GitHub tenant');
  } finally {
    empty.close();
  }
});

test('approval and redemption are single-use; only the pinned revision reaches the importer', async () => {
  using f = fixture();
  const browser = await f.login();
  const { deviceCode, userCode } = await f.start();
  expect((await f.poll(deviceCode)).status).toBe(202);
  denied(await f.poll(userCode));
  expect((await browser.approve(userCode)).status).toBe(204);
  denied(await browser.approve(userCode));
  const grant = await f.redeem(deviceCode);
  denied(await f.poll(deviceCode));
  denied(await grant.load({ ...source, repo: 'studio/other' }));
  denied(await grant.load({ ...source, revision: 'c'.repeat(40) }));
  expect(f.imports).toEqual([]);
  const response = await grant.load();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ...source, tree });
  expect(f.imports).toEqual([{ target: f.binding, revision: source.revision }]);
});

test('approval requires the bound tenant, browser context and exact repository selection', async () => {
  using f = fixture();
  const browser = await f.login(), other = await f.login('blue');
  const { deviceCode, userCode } = await f.start();
  denied(await other.approve(userCode));
  denied(await browser.approve(userCode, source, 'wrong-context'));
  denied(await browser.approve(userCode, { ...source, repo: 'studio/other' }));
  denied(await browser.approve(userCode, { ...source, revision: 'c'.repeat(40) }));
  expect((await f.poll(deviceCode)).status).toBe(202);
});

test('provider revocation while fetching prevents commit', async () => {
  using f = fixture();
  const grant = await f.pair();
  f.hooks.duringImport = async () => { f.hooks.provider.active = async () => false; };
  denied(await grant.load());
  expect(f.imports).toHaveLength(1);
});

test('one approval permits one import even during concurrent redemption', async () => {
  using f = fixture();
  const grant = await f.pair();
  const responses = await Promise.all([grant.load(), grant.load()]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 403]);
  denied(await grant.load());
  expect(f.imports).toHaveLength(1);
  expect((await grant.revoke()).status).toBe(204);
});

test('removing the editor before redemption prevents token issuance', async () => {
  using f = fixture();
  const browser = await f.login();
  const { deviceCode, userCode } = await f.start();
  expect((await browser.approve(userCode)).status).toBe(204);
  f.remove();
  denied(await f.poll(deviceCode));
});

for (const reason of ['role removal', 'logout', 'explicit revocation', 'installation deletion']) {
  for (const inFlight of [false, true]) {
    test(`${reason} denies ${inFlight ? 'an in-flight' : 'a new'} import`, async () => {
      using f = fixture();
      const grant = await f.pair();
      let invalidated = false;
      async function invalidate() {
        if (reason === 'role removal') f.remove();
        if (reason === 'logout') expect((await grant.logout()).status).toBe(204);
        if (reason === 'explicit revocation') expect((await grant.revoke()).status).toBe(204);
        if (reason === 'installation deletion') {
          expect((await f.deletion()).status).toBe(204);
          expect((await f.deletion()).status).toBe(204);
        }
        invalidated = true;
      }
      if (inFlight) f.hooks.duringImport = invalidate;
      else await invalidate();
      denied(await grant.load());
      expect(invalidated).toBe(true);
      expect(f.imports).toHaveLength(inFlight ? 1 : 0);
    });
  }
}

test('a forged webhook neither revokes the grant nor consumes the real delivery', async () => {
  using f = fixture();
  const grant = await f.pair();
  denied(await f.deletion('wrong-secret'));
  expect((await f.webhook('installation', { action: 'deleted' }, webhookSecret, 988)).status).toBe(403);
  expect((await f.deletion(webhookSecret, 'issue_comment')).status).toBe(204);
  expect((await grant.load()).status).toBe(200);
  const other = await f.pair();
  expect((await f.deletion()).status).toBe(204);
  denied(await other.load());
  expect(f.imports).toHaveLength(1);
});

async function revokeBeforeBackup(original: string, action: string) {
  using f = fixture(original);
  const grant = await f.pair();
  const removal = (id: number) => f.webhook('installation_repositories', {
    action: 'removed', repositories_removed: [{ id, full_name: 'private-webhook-name' }],
  });
  expect((await removal(f.binding.repositoryId + 1)).status).toBe(204);
  expect((await grant.load()).status).toBe(200);
  const pending = await f.pair();
  const revoke = () => action === 'suspend' ? f.webhook('installation', { action }) : removal(f.binding.repositoryId);
  expect((await revoke()).status).toBe(204);
  expect((await revoke()).status).toBe(204);
  expect((await pending.load()).status).toBe(403);
  expect(f.imports).toHaveLength(1);
  return { connect: f.connect, invitations: f.invitations, binding: f.binding, token: grant.token };
}

for (const action of ['suspend', 'removed']) {
  test(`signed webhook (${action}) survives a cold restore without reviving pairing or exposing credentials`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-pairing-'));
    const original = join(dir, 'desk.sqlite');
    const copy = join(dir, 'restored.sqlite');
    try {
      const { connect, invitations, binding, token } = await revokeBeforeBackup(original, action);
      copyFileSync(original, copy);
      const restored = new DeskStore(copy, { environment: 'staging', bootstrap: false });
      try {
        const grants = new Set(invitations);
        const [owner, editor, foreign] = invitations;
        restored.requireProject(owner, binding.orgId, binding.projectId);
        expect(restored.access(editor, grants)).toMatchObject({
          organizations: [{ id: binding.orgId, role: 'editor', projects: [{ id: binding.projectId }] }],
        });
        expect(restored.access(foreign, grants)).toEqual({ status: 200, organizations: [] });
        const result = await connect(restored).fetch(new Request(origin + '/api/cli/start', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(source),
        }));
        expect(result.status).toBe(403);
      } finally {
        restored.close();
      }
      const db = new Database(copy, { readonly: true });
      try {
        expect(db.query('SELECT * FROM github_imports').all()).toEqual([{
          project: binding.projectId, repository: binding.repositoryId, revision: source.revision, tree, files: JSON.stringify(files),
        }]);
        const events = db.query('SELECT * FROM github_events').all();
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ installation: binding.installationId, revoked: 1 });
        const audit = db.query('SELECT * FROM audit').all();
        expect(audit).toContainEqual(expect.objectContaining({ action: 'github-import', status: 200 }));
        const history = JSON.stringify({ audit, events });
        for (const value of [webhookSecret, token, source.repo, source.revision, 'private-webhook-name', files[0].path, files[0].content]) {
          expect(history).not.toContain(value);
        }
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
