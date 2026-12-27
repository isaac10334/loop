import { expect, test } from 'bun:test';
import { createIssuer } from './issuer-fixture';
import { createAuth } from './server';
import { createWorkOS } from './workos';

const origin = 'https://loop.test';
const flowCookie = '__Host-loop-flow', sessionCookie = '__Host-loop-session';

function cookie(response: Response, name: string) {
  const value = response.headers.getSetCookie().find(item => item.startsWith(`${name}=`));
  if (!value || value.startsWith(`${name}=;`)) throw new Error(`Missing ${name}`);
  const [pair, ...attributes] = value.split('; ');
  expect(attributes).toContain('Secure');
  expect(attributes).toContain('HttpOnly');
  expect(attributes).toContain('Path=/');
  expect(attributes).toContain(name === flowCookie ? 'SameSite=Lax' : 'SameSite=Strict');
  expect(value).not.toMatch(/;\s*domain=/i);
  return pair;
}

function app(fixture: Awaited<ReturnType<typeof createIssuer>>, now?: () => number) {
  const { issuer, subject, organizationId } = fixture;
  const invitations = [{ issuer, subject, organizationId, principal: 'alice', tenant: 'team' }];
  const auth = createAuth({ origin, provider: createWorkOS(fixture), invitations, now });
  const get = (url: URL | string, cookie = '') => auth.fetch(new Request(new URL(url, origin), { headers: { cookie } }));
  const post = (action: 'start' | 'logout', cookie = '') => auth.fetch(new Request(`${origin}/auth/${action}`, {
    method: 'POST', headers: { Origin: origin, 'X-Loop-Action': action, cookie },
  }));
  async function start(previous = '') {
    const response = await post('start', previous);
    expect(response.status).toBe(200);
    const body = await response.json() as { url: string };
    expect(body).toEqual({ url: expect.any(String) });
    const url = new URL(body.url);
    expect(url.origin).toBe(fixture.apiOrigin);
    expect(url.searchParams.get('redirect_uri')).toBe(`${origin}/auth/callback`);
    expect(url.searchParams.has('code_verifier')).toBe(false);
    expect(url.searchParams.has('client_secret')).toBe(false);
    const redirect = await fetch(url, { redirect: 'manual' });
    expect(redirect.status).toBe(302);
    const callback = new URL(redirect.headers.get('location')!);
    expect(callback.searchParams.get('state')).toBe(url.searchParams.get('state'));
    expect(callback.searchParams.get('code')).toBeTruthy();
    return { callback, binding: cookie(response, flowCookie) };
  }
  return { get, post, start };
}

function denied(response: Response) {
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe('/?error=signin');
  expect(response.headers.getSetCookie().some(value => /^__Host-loop-session=[^;]/.test(value))).toBe(false);
}

test('AuthKit S256 exchange and RS256 verification establish only a Loop session; logout revokes upstream', async () => {
  await using issuer = await createIssuer();
  const now = Date.now();
  const { start, get, post } = app(issuer, () => now);
  const { callback, binding } = await start();
  const response = await get(callback, binding);
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe('/');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(response.headers.get('cache-control')).toBe('no-store');
  const session = cookie(response, sessionCookie);
  expect(session).toMatch(/^__Host-loop-session=[\w-]{43}$/);
  const view = await get('/api/session', session);
  expect(view.status).toBe(200);
  expect(await view.json()).toEqual({ principal: 'alice', tenant: 'team', expiresAt: now + 300_000 });
  expect((await post('logout', session)).status).toBe(204);
  expect((await get('/api/session', session)).status).toBe(401);
  expect(issuer.calls).toEqual({ authenticate: 1, jwks: 1, list: 2, revoke: 1 });
});

const failures: [string, Parameters<typeof createIssuer>[0]][] = [
  ['wrong issuer', { claims: { iss: 'https://other.test' } }],
  ['wrong client', { claims: { client_id: 'client_other' } }],
  ['missing client', { claims: { client_id: undefined } }],
  ['conflicting audience', { claims: { aud: 'client_other' } }],
  ['multiple audiences', { claims: { aud: ['client_fixture', 'client_other'] } }],
  ['wrong signing key with the same kid', { wrongSigningKey: true }],
  ['expired token', { claims: { exp: Math.floor(Date.now() / 1000) - 60 } }],
  ['missing expiry', { claims: { exp: undefined } }],
  ['mismatched user', { claims: { sub: 'user_other' } }],
  ['wrong token organization', { claims: { org_id: 'org_other' } }],
  ['wrong exchange organization', { responseOrganizationId: 'org_other' }],
  ['missing session identifier', { claims: { sid: undefined } }],
  ['token actor', { claims: { act: { sub: 'user_operator' } } }],
  ['agent token', { claims: { sub_profile: 'agent' } }],
  ['widget token', { claims: { sub_type: 'widget' } }],
  ['missing auth time', { claims: { auth_time: undefined } }],
  ['exchange impersonator', { impersonator: true }],
  ['impersonation method without actor metadata', { exchangeMethod: 'Impersonation' }],
];
for (const [reason, options] of failures) {
  test(`callback rejects ${reason} before accepting a provider session`, async () => {
    await using issuer = await createIssuer(options);
    const { start, get } = app(issuer);
    const { callback, binding } = await start();
    denied(await get(callback, binding));
    expect(issuer.calls).toEqual({ authenticate: 1, jwks: 1, list: 0, revoke: 0 });
  });
}

test('credentialed SDK URLs ignore inherited endpoint overrides', async () => {
  const overrides = { WORKOS_API_HOSTNAME: 'other.test', WORKOS_API_PORT: '8080', WORKOS_API_HTTPS: 'false' };
  const saved = Object.keys(overrides).map(key => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, overrides);
    const provider = createWorkOS({ clientId: 'client_fixture', organizationId: 'org_fixture',
      apiKey: 'sk_test_fixture', issuer: 'https://api.workos.com/user_management/client_fixture' });
    const { url } = await provider.start(`${origin}/auth/callback`);
    expect(new URL(url).origin).toBe('https://api.workos.com');
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('a cross-site return with only the flow cookie retires the prior Strict session', async () => {
  await using issuer = await createIssuer();
  const { start, get } = app(issuer);
  const first = await start();
  const oldSession = cookie(await get(first.callback, first.binding), sessionCookie);
  const next = await start(oldSession);
  const current = cookie(await get(next.callback, next.binding), sessionCookie);
  expect((await get('/api/session', oldSession)).status).toBe(401);
  expect((await get('/api/session', current)).status).toBe(200);
});

test('a live session marked as impersonated is denied without actor metadata', async () => {
  await using issuer = await createIssuer({ sessionMethod: 'impersonation' });
  const { start, get } = app(issuer);
  const { callback, binding } = await start();
  denied(await get(callback, binding));
  expect(issuer.calls.list).toBe(1);
});

test('a code issued for another S256 challenge fails and consumes the flow', async () => {
  await using issuer = await createIssuer();
  const { start, get } = app(issuer);
  const first = await start(), second = await start();
  const swapped = new URL(first.callback);
  swapped.searchParams.set('code', second.callback.searchParams.get('code')!);
  denied(await get(swapped, first.binding));
  denied(await get(first.callback, first.binding));
  expect(issuer.calls).toEqual({ authenticate: 1, jwks: 0, list: 0, revoke: 0 });
});

test('state and browser cookie must match a single flow before code exchange', async () => {
  await using issuer = await createIssuer();
  const { start, get } = app(issuer);
  const a = await start(), b = await start();
  expect(a.binding).not.toBe(b.binding);
  expect(a.callback.searchParams.get('state')).not.toBe(b.callback.searchParams.get('state'));
  denied(await get(a.callback));
  denied(await get(a.callback, b.binding));
  denied(await get(a.callback, `${a.binding}; ${b.binding}`));
  const tampered = new URL(a.callback);
  tampered.searchParams.set('state', 'wrong');
  denied(await get(tampered, a.binding));
  expect(issuer.calls.authenticate).toBe(0);
});

test('duplicate parameters and provider errors do not redeem a valid code', async () => {
  await using issuer = await createIssuer();
  const { start, get } = app(issuer);
  for (const parameter of ['state', 'code', 'error']) {
    const { callback, binding } = await start();
    callback.searchParams.append(parameter, 'unexpected');
    denied(await get(callback, binding));
  }
  expect(issuer.calls.authenticate).toBe(0);
});

test('callback expires exactly five minutes after start, before code exchange', async () => {
  await using issuer = await createIssuer();
  let now = Date.now();
  const { start, get } = app(issuer, () => now);
  const { callback, binding } = await start();
  now += 300_000;
  denied(await get(callback, binding));
  expect(issuer.calls.authenticate).toBe(0);
});

test('a flow expiring during the exchange cannot establish a session', async () => {
  await using issuer = await createIssuer();
  const startTime = Date.now();
  const { start, get } = app(issuer, () => startTime + (issuer.calls.authenticate ? 300_000 : 0));
  const { callback, binding } = await start();
  denied(await get(callback, binding));
  expect(issuer.calls.authenticate).toBe(1);
});

test('a signed token for an already revoked provider session cannot establish a Loop session', async () => {
  await using issuer = await createIssuer({ sessionStatus: 'revoked' });
  const { start, get } = app(issuer);
  const { callback, binding } = await start();
  denied(await get(callback, binding));
  expect(issuer.calls.list).toBe(1);
});

test('concurrent and subsequent callback replays cannot reach a second exchange', async () => {
  await using issuer = await createIssuer();
  const { start, get } = app(issuer);
  const { callback, binding } = await start();
  const [first, replay] = await Promise.all([get(callback, binding), get(callback, binding)]);
  expect(first.headers.get('location')).toBe('/');
  denied(replay);
  denied(await get(callback, binding));
  expect(issuer.calls.authenticate).toBe(1);
});
