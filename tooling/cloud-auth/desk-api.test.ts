import { expect, test } from 'bun:test';
import type { DeskCommand, DeskView, IdentityProvider, Invitation } from './contracts';
import { DeskStore } from './desk';
import { createAuth } from './server';

const origin = 'https://loop.test';
const organization = { action: 'organization', name: 'Studio' } as const;
const project = { action: 'project', name: 'Sketch' } as const;
const invitation = (principal: string, tenant = 'red'): Invitation => ({
  issuer: 'https://identity.test', subject: `user-${principal}`, organizationId: `org-${tenant}`, principal, tenant,
});

function cookie(response: Response, name: string) {
  const pair = response.headers.getSetCookie().find(value => value.startsWith(`${name}=`))?.split(';')[0];
  if (!pair || pair === `${name}=`) throw new Error(`missing ${name}`);
  return pair;
}

function fixture() {
  let now = 1_800_000_000_000;
  const invitations = [invitation('alice'), invitation('bob'), invitation('dave'), invitation('bob', 'blue'), invitation('carol', 'blue')];
  const provider: IdentityProvider = {
    async start() { return { url: 'https://identity.test/?state=test', state: 'test', codeVerifier: 'test' }; },
    async exchange(code) {
      const account = invitations.find(entry => `${entry.tenant}-${entry.principal}` === code);
      if (!account) throw new Error('unknown account');
      const { issuer, subject, organizationId } = account;
      return { issuer, subject, organizationId, sessionId: crypto.randomUUID(), expiresAt: now + 600_000 };
    },
    async active() { return true; },
    async revoke() {},
  };
  const desk = new DeskStore(':memory:');
  const auth = createAuth({ origin, provider, invitations, desk, now: () => now });
  const request = (path: string, init: RequestInit) => auth.fetch(new Request(origin + path, init));
  async function login(principal: string, tenant = 'red') {
    const start = await request('/auth/start', { method: 'POST', headers: { Origin: origin, 'X-Loop-Action': 'start' } });
    const callback = await request(`/auth/callback?state=test&code=${tenant}-${principal}`, {
      headers: { cookie: cookie(start, '__Host-loop-flow') },
    });
    const session = cookie(callback, '__Host-loop-session');
    const get = () => request('/api/desk', { headers: { cookie: session } });
    async function view(response: Response) {
      expect(response.status).toBe(200);
      const result = await response.json() as DeskView;
      expect(result).toMatchObject({ principal, tenant });
      return result;
    }
    const read = async () => view(await get());
    const { context } = await read();
    function post(command: unknown, overrides: Record<string, string | null> = {}) {
      const headers = new Headers({ cookie: session, Origin: origin, 'Content-Type': 'application/json',
        'X-Loop-Action': 'desk', 'X-Loop-Context': context });
      for (const [key, value] of Object.entries(overrides)) {
        if (value === null) headers.delete(key);
        else headers.set(key, value);
      }
      return request('/api/desk', { method: 'POST', headers, body: JSON.stringify(command) });
    }
    const write = async (command: DeskCommand) => view(await post(command));
    return { get, read, post, write, context };
  }
  return { auth, provider, login, expire() { now += 300_000; }, [Symbol.dispose]() { desk.close(); } };
}

function target(view: DeskView) {
  expect(view.organizations).toHaveLength(1);
  const { id, version } = view.organizations[0];
  return { orgId: id, version };
}

test('owner grants immediate viewer access, promotes and demotes an editor, then removes access', async () => {
  using f = fixture();
  const alice = await f.login('alice'), bob = await f.login('bob');
  const created = await alice.write(organization);
  expect(created.organizations[0]).toMatchObject({ name: 'Studio', role: 'owner', projects: [],
    members: [{ principal: 'alice', role: 'owner' }] });
  expect((await bob.read()).organizations).toEqual([]);
  expect((await bob.post({ ...project, ...target(created) })).status).toBe(403);

  const invited = await alice.write({ action: 'invite', ...target(created), principal: 'bob' });
  expect(invited.organizations[0].members).toContainEqual({ principal: 'bob', role: 'viewer' });
  const viewer = await bob.read();
  expect(viewer.organizations[0]).toMatchObject({ id: target(created).orgId, role: 'viewer', members: [] });
  expect((await bob.post({ ...project, ...target(viewer) })).status).toBe(403);
  const promote = { action: 'role', principal: 'bob', role: 'editor' } as const;
  expect((await bob.post({ ...promote, ...target(viewer) })).status).toBe(403);
  await alice.write({ ...promote, ...target(invited) });
  const editor = await bob.read();
  expect(editor.organizations[0]).toMatchObject({ role: 'editor', members: [] });
  for (const command of [{ action: 'invite', principal: 'dave' }, { action: 'role', principal: 'alice', role: 'viewer' },
    { action: 'remove', principal: 'alice' }]) {
    expect((await bob.post({ ...command, ...target(editor) })).status).toBe(403);
  }
  const edited = await bob.write({ ...project, ...target(editor) });
  expect(edited.organizations[0].projects).toMatchObject([{ name: 'Sketch' }]);
  expect(edited.organizations[0].members).toEqual([]);
  expect((await alice.read()).organizations[0].projects).toEqual(edited.organizations[0].projects);
  // Demotion lands while Bob's project write is awaiting the provider check.
  const active = f.provider.active;
  f.provider.active = async () => {
    f.provider.active = active;
    await alice.write({ ...promote, ...target(edited), role: 'viewer' });
    return true;
  };
  const stale = { ...project, ...target(edited), name: 'Late' };
  expect((await bob.post(stale)).status).toBe(403);
  const demoted = await bob.read();
  expect(demoted.organizations[0].role).toBe('viewer');
  const removed = await alice.write({ action: 'remove', ...target(demoted), principal: 'bob' });
  expect((await bob.post(stale)).status).toBe(403);
  expect((await bob.read()).organizations).toEqual([]);
  expect(removed.organizations[0].projects).toEqual(edited.organizations[0].projects);
  expect((await bob.write({ ...organization, name: 'Workshop' })).organizations[0].role).toBe('owner');
});

test('only exact invited principals in this tenant can join; the same principal in another tenant stays outside', async () => {
  using f = fixture();
  const alice = await f.login('alice'), blueBob = await f.login('bob', 'blue');
  const created = await alice.write(organization);
  const invite = { action: 'invite', ...target(created) } as const;
  expect((await alice.post({ action: 'role', ...target(created), principal: 'alice', role: 'viewer' })).status).toBe(403);
  expect((await alice.post({ action: 'remove', ...target(created), principal: 'alice' })).status).toBe(403);
  for (const principal of ['carol', 'Bob', 'user-bob', 'unknown']) {
    expect((await alice.post({ ...invite, principal })).status).toBe(403);
  }
  const invited = await alice.write({ ...invite, principal: 'bob' });
  expect((await alice.post({ ...invite, ...target(invited), principal: 'bob' })).status).toBe(409);
  const promoted = await alice.write({ action: 'role', ...target(invited), principal: 'bob', role: 'editor' });
  expect((await blueBob.read()).organizations).toEqual([]);
  expect((await blueBob.post({ ...project, ...target(promoted) })).status).toBe(403);
  expect(await alice.read()).toEqual(promoted);
});

test('stale authorized writes conflict without overwriting the winning project or changing membership', async () => {
  using f = fixture();
  const alice = await f.login('alice');
  const initial = target(await alice.write(organization));
  const updated = await alice.write({ ...project, ...initial });
  expect(target(updated).version).toBeGreaterThan(initial.version);
  expect((await alice.post({ ...project, ...initial, name: 'Late' })).status).toBe(409);
  expect((await alice.post({ action: 'invite', ...initial, principal: 'bob' })).status).toBe(409);
  const after = await alice.read();
  expect(after).toEqual({ ...updated, events: [
    { action: 'invite', at: expect.any(Number), status: 409 },
    { action: 'project', at: expect.any(Number), status: 409 },
    ...updated.events!,
  ] });
});

test('desk writes require same origin, the desk action and the context of this specific session', async () => {
  using f = fixture();
  const alice = await f.login('alice'), other = await f.login('alice');
  expect(other.context).not.toBe(alice.context);
  const invalid: Record<string, string | null>[] = [
    { Origin: null }, { Origin: 'https://other.test' }, { 'X-Loop-Action': null }, { 'X-Loop-Action': 'logout' },
    { 'X-Loop-Context': null }, { 'X-Loop-Context': other.context },
  ];
  for (const headers of invalid) expect((await alice.post(organization, headers)).status).toBe(403);
  expect((await alice.post(organization, { 'Content-Type': 'text/plain' })).status).toBe(400);
  expect((await alice.read()).organizations).toEqual([]);
});

test('invalid names, forged authority and unsupported roles cannot change desk state', async () => {
  using f = fixture();
  const alice = await f.login('alice');
  const created = await alice.write(organization);
  const current = target(created);
  for (const command of [null, { ...organization, name: ' ' }, { ...organization, tenant: 'blue' },
    { ...project, ...current, version: 1.5 }, { ...project, ...current, principal: 'bob' },
    { action: 'invite', ...current, principal: 'bob', role: 'editor' },
    { action: 'role', ...current, principal: 'bob', role: 'owner' }]) {
    expect((await alice.post(command)).status).toBe(400);
  }
  expect(await alice.read()).toEqual(created);
});

for (const reason of ['inactive', 'expired', 'replaced', 'unavailable']) {
  test(`desk rechecks the session before committing a write: ${reason}`, async () => {
    using f = fixture();
    const alice = await f.login('alice');
    f.provider.active = async () => {
      if (reason === 'unavailable') throw new Error('provider unavailable');
      if (reason === 'expired') f.expire();
      if (reason === 'replaced') {
        f.auth.removeInvitation('red', 'alice');
        f.auth.invite(invitation('alice'));
      }
      return reason !== 'inactive';
    };
    expect((await alice.post(organization)).status).toBe(reason === 'unavailable' ? 503 : 401);
    f.provider.active = async () => true;
    if (reason !== 'unavailable') expect((await alice.get()).status).toBe(401);
    expect((await (await f.login('alice')).read()).organizations).toEqual([]);
  });
}
