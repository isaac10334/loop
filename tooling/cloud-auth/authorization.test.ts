import { expect, test } from 'bun:test';
import type { Identity, IdentityProvider, Invitation, SessionView } from './contracts';
import { createAuth } from './server';

const origin = 'https://loop.test', initialTime = 1_800_000_000_000;
const binding = { issuer: 'https://identity.test', subject: 'user-alice', organizationId: 'org-red' };
const invitation: Invitation = { ...binding, tenant: 'red', principal: 'member-one' };
const sessionCookie = '__Host-loop-session';

class FakeProvider implements IdentityProvider {
  claims = { ...binding, email: 'alice@example.test', expiresAt: initialTime + 600_000 };
  starts = 0;
  inactive = new Set<string>();
  revokeAttempts: string[] = [];
  failRevoke = false;

  async start() {
    const state = `state-${++this.starts}`;
    return { url: `https://identity.test/authorize?state=${state}`, state, codeVerifier: `verifier-${this.starts}` };
  }
  async exchange(code: string, codeVerifier: string): Promise<Identity> {
    if (code !== `code-${this.starts}` || codeVerifier !== `verifier-${this.starts}`) throw new Error('wrong flow');
    return { ...this.claims, sessionId: `provider-session-${this.starts}` };
  }
  async active(identity: Identity) { return !this.inactive.has(identity.sessionId); }
  async revoke(identity: Identity) {
    this.revokeAttempts.push(identity.sessionId);
    if (this.failRevoke) throw new Error('provider unavailable');
    this.inactive.add(identity.sessionId);
  }
}

function cookie(response: Response, name: string) {
  const pair = response.headers.getSetCookie().find(value => value.startsWith(`${name}=`))?.split(';')[0];
  if (!pair || pair === `${name}=`) throw new Error(`missing ${name}`);
  return pair;
}

function fixture(invitations: Invitation[] = [invitation]) {
  const provider = new FakeProvider();
  let now = initialTime;
  const auth = createAuth({ origin, provider, invitations, now: () => now });
  const get = (path: string, cookie: string) => auth.fetch(new Request(origin + path, { headers: { cookie } }));
  const post = (action: 'start' | 'logout', cookie = '', headers: Record<string, string> = { Origin: origin, 'X-Loop-Action': action }) =>
    auth.fetch(new Request(`${origin}/auth/${action}`, { method: 'POST', headers: { cookie, ...headers } }));

  async function callback() {
    const start = await post('start');
    expect(start.status).toBe(200);
    const { url } = await start.json() as { url: string };
    const state = new URL(url).searchParams.get('state');
    const response = await get(`/auth/callback?state=${state}&code=code-${provider.starts}`, cookie(start, '__Host-loop-flow'));
    expect(response.status).toBe(303);
    return response;
  }
  async function login() {
    const response = await callback();
    expect(response.headers.get('location')).toBe('/');
    return cookie(response, sessionCookie);
  }
  async function denied() {
    const response = await callback();
    expect(response.headers.get('location')).toBe('/?error=signin');
    expect(response.headers.getSetCookie().some(value => /^__Host-loop-session=[^;]/.test(value))).toBe(false);
  }
  return { auth, provider, get, post, login, denied, advance(ms: number) { now += ms; } };
}

test('only an explicit invitation grants access; the Loop principal survives email and provider session changes', async () => {
  const { auth, provider, get, login, denied } = fixture([]);
  await denied();
  auth.invite(invitation);
  const expected: SessionView = { principal: 'member-one', tenant: 'red', expiresAt: initialTime + 300_000 };
  for (const email of ['alice@example.test', 'renamed@example.test']) {
    provider.claims.email = email;
    const response = await get('/api/session', await login());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expected);
  }
});

for (const mismatch of [{ issuer: 'https://other.test' }, { subject: 'user-bob' }, { organizationId: 'org-blue' }]) {
  test(`the same email cannot substitute for a matching ${Object.keys(mismatch)[0]}`, async () => {
    const { provider, login, denied } = fixture();
    await login();
    Object.assign(provider.claims, mismatch);
    await denied();
  });
}

test('even a principal invited to two tenants needs a session bound to the requested organization', async () => {
  const { provider, get, login } = fixture([invitation, { ...invitation, organizationId: 'org-blue', tenant: 'blue' }]);
  const red = await login();
  const own = await get('/api/tenants/red', red);
  expect(own.status).toBe(200);
  expect(await own.json()).toEqual(await (await get('/api/session', red)).json());
  expect((await get('/api/tenants/blue', red)).status).toBe(403);
  provider.claims.organizationId = 'org-blue';
  const blue = await login();
  expect(await (await get('/api/tenants/blue', blue)).json()).toMatchObject({ principal: 'member-one', tenant: 'blue' });
  expect((await get('/api/tenants/red', blue)).status).toBe(403);
});

test('removal denies access and re-inviting the same principal cannot resurrect an unused old session', async () => {
  const { auth, get, login, denied } = fixture();
  const first = await login(), second = await login();
  auth.removeInvitation('red', 'member-one');
  expect((await get('/api/session', second)).status).toBe(401);
  await denied();
  auth.invite({ ...invitation });
  expect((await get('/api/session', first)).status).toBe(401);
  expect((await get('/api/session', await login())).status).toBe(200);
});

for (const operation of ['callback', 'tenant request']) {
  test(`remove and re-invite during a provider check invalidates the in-flight ${operation}`, async () => {
    const { auth, provider, get, login, denied } = fixture();
    const session = await login();
    provider.active = async () => {
      await Promise.resolve();
      auth.removeInvitation('red', 'member-one');
      auth.invite({ ...invitation });
      return true;
    };
    if (operation === 'callback') await denied();
    else expect((await get('/api/tenants/red', session)).status).toBe(401);
  });
}

test('provider revocation invalidates an otherwise unexpired session', async () => {
  const { provider, get, login } = fixture();
  const session = await login();
  expect((await get('/api/session', session)).status).toBe(200);
  provider.inactive.add('provider-session-1');
  expect((await get('/api/session', session)).status).toBe(401);
});

for (const lifetime of [60_000, 600_000]) {
  test(`session ends at the earlier of five minutes and provider expiry (${lifetime} ms token)`, async () => {
    const { provider, get, login, advance } = fixture();
    provider.claims.expiresAt = initialTime + lifetime;
    const session = await login(), ttl = Math.min(lifetime, 300_000);
    advance(ttl - 1);
    const valid = await get('/api/session', session);
    expect(valid.status).toBe(200);
    expect(await valid.json()).toEqual({ principal: 'member-one', tenant: 'red', expiresAt: initialTime + ttl });
    advance(1);
    expect((await get('/api/session', session)).status).toBe(401);
  });
}

test('start and logout require both same origin and the correct action before side effects', async () => {
  const { provider, get, post, login } = fixture();
  const session = await login();
  for (const action of ['start', 'logout'] as const) {
    const marker = { 'X-Loop-Action': action };
    const invalid: Record<string, string>[] = [
      marker, { Origin: 'https://other.test', ...marker }, { Origin: origin },
      { Origin: origin, 'X-Loop-Action': action === 'start' ? 'logout' : 'start' },
    ];
    for (const headers of invalid) expect((await post(action, session, headers)).status).toBe(403);
  }
  expect(provider.starts).toBe(1);
  expect(provider.revokeAttempts).toEqual([]);
  expect((await get('/api/session', session)).status).toBe(200);
});

for (const failRevoke of [false, true]) {
  test(`logout invalidates the local cookie when provider revocation ${failRevoke ? 'fails' : 'succeeds'}`, async () => {
    const { provider, get, post, login } = fixture();
    const session = await login();
    provider.failRevoke = failRevoke;
    const response = await post('logout', session);
    expect(response.status).toBe(failRevoke ? 502 : 204);
    expect(provider.revokeAttempts).toEqual(['provider-session-1']);
    expect(response.headers.getSetCookie().some(value => value.startsWith(`${sessionCookie}=;`) && value.includes('Max-Age=0'))).toBe(true);
    provider.active = async () => true; // Local invalidation must not depend on provider propagation.
    expect((await get('/api/session', session)).status).toBe(401);
  });
}
