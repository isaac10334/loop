import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import type { DeskCommand, DeskView, IdentityProvider, Invitation } from './contracts';
import { DeskStore } from './desk';
import { createAuth } from './server';

const origin = 'https://loop.test';
const source = { repo: 'studio/sketch', revision: 'a'.repeat(40) };
const tree = 'b'.repeat(40);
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

function fixture() {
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
  const desk = new DeskStore(':memory:');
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
  const auth = createAuth({ origin, provider, invitations, desk, github: {
    binding, webhookSecret,
    async importRevision(target, revision) {
      imports.push({ target, revision });
      await hooks.duringImport();
      return { repo: target.repo, revision, tree, files: [
        { path: 'README.md', sha: 'ce013625030ba8dba906f756967f9e9ca394464a', content: 'hello\n' },
      ] };
    },
  } });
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
  function deletion(secret = webhookSecret, event = 'installation') {
    const body = { action: 'deleted', installation: { id: binding.installationId, app_id: 987 } };
    const signature = createHmac('sha256', secret).update(JSON.stringify(body)).digest('hex');
    return post('/api/github/webhook', body, { 'X-GitHub-Event': event, 'X-GitHub-Delivery': delivery,
      'X-Hub-Signature-256': `sha256=${signature}` });
  }
  const remove = () => owner({ action: 'remove', orgId, version, principal: 'bob' });
  return { login, start, poll, redeem, pair, imports, hooks, remove, deletion, binding, [Symbol.dispose]() { desk.close(); } };
}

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
  expect((await f.deletion(webhookSecret, 'issue_comment')).status).toBe(204);
  expect((await grant.load()).status).toBe(200);
  const other = await f.pair();
  expect((await f.deletion()).status).toBe(204);
  denied(await other.load());
  expect(f.imports).toHaveLength(1);
});
