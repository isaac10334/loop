import { expect, test } from 'bun:test';
import type { DeskView, IdentityProvider } from './contracts';
import { DeskStore } from './desk';
import { createAuth } from './server';

const origin = 'https://desk.loop.test';
const sibling = 'https://other.loop.test';
const flow = '__Host-loop-flow', session = '__Host-loop-session';

function cookie(response: Response, name: string, seconds: number) {
  const values = response.headers.getSetCookie().filter(value => value.startsWith(`${name}=`));
  expect(values).toHaveLength(1);
  const [pair, ...attributes] = values[0].split('; ');
  expect(attributes.sort()).toEqual(['HttpOnly', `Max-Age=${seconds}`, 'Path=/',
    name === flow ? 'SameSite=Lax' : 'SameSite=Strict', 'Secure'].sort());
  expect(pair === `${name}=`).toBe(seconds === 0);
  return pair;
}

function fixture() {
  const now = 1_800_000_000_000;
  const identity = { issuer: 'https://issuer.test', subject: 'user-a', organizationId: 'org-a' };
  const provider: IdentityProvider = {
    async start() { return { url: 'https://issuer.test/?state=test', state: 'test', codeVerifier: 'fixture' }; },
    async exchange() { return { ...identity, sessionId: 'provider-session', expiresAt: now + 90_000 }; },
    async active() { return true; },
    async revoke() {},
  };
  const desk = new DeskStore(':memory:');
  const invitations = [{ ...identity, principal: 'alice', tenant: 'red' }];
  const auth = createAuth({ origin, provider, invitations, desk, now: () => now });
  async function request(path: string, init?: RequestInit) {
    const response = await auth.fetch(new Request(new URL(path, origin), init));
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.has('access-control-allow-origin')).toBe(false);
    expect(response.headers.has('access-control-allow-credentials')).toBe(false);
    return response;
  }
  async function start(cookieHeader = '', review?: string) {
    const headers = new Headers({ Origin: origin, 'X-Loop-Action': 'start', cookie: cookieHeader });
    if (review) headers.set('X-Loop-Review', review);
    const response = await request('/auth/start', { method: 'POST', headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ url: 'https://issuer.test/?state=test' });
    return cookie(response, flow, 300);
  }
  const callback = (cookie: string, result = 'code=ok') =>
    request(`/auth/callback?state=test&${result}`, { headers: { cookie } });
  async function login() {
    const response = await callback(await start());
    expect(response.headers.get('location')).toBe('/');
    cookie(response, flow, 0);
    return cookie(response, session, 90);
  }
  const read = (cookie: string) => request('/api/desk', { headers: { cookie } });
  async function view(cookie: string) {
    const response = await read(cookie);
    expect(response.status).toBe(200);
    return await response.json() as DeskView;
  }
  return { request, start, callback, login, read, view, [Symbol.dispose]() { desk.close(); } };
}

test('interruption consumes only the flow; logout clears both host cookies and retires a pending return', async () => {
  using f = fixture();
  const first = await f.login();
  const pending = await f.start(first);
  const cancelled = await f.callback(pending, 'error=access_denied');
  expect(cancelled.headers.get('location')).toBe('/?error=signin');
  cookie(cancelled, flow, 0);
  expect(cancelled.headers.getSetCookie()).toHaveLength(1);
  expect((await f.callback(pending)).headers.get('location')).toBe('/?error=signin');
  expect((await f.read(first)).status).toBe(200);
  const peer = await f.login();
  const replacement = await f.start(first);
  const logout = await f.request('/auth/logout', { method: 'POST',
    headers: { Origin: origin, 'X-Loop-Action': 'logout', cookie: `${first}; ${replacement}` } });
  expect(logout.status).toBe(204);
  cookie(logout, flow, 0);
  cookie(logout, session, 0);
  expect((await f.callback(replacement)).headers.get('location')).toBe('/?error=signin');
  expect((await f.read(first)).status).toBe(401);
  expect((await f.read(peer)).status).toBe(200);
});

test('only the initiating flow can carry a review selector, never a return URL, across sign-in', async () => {
  using f = fixture();
  const id = crypto.randomUUID();
  const pending = await f.start('', id);
  const other = await f.start('', `${sibling}/#retry=${id}`);
  expect((await f.callback(other)).headers.get('location')).toBe('/');
  const completed = await f.callback(pending, `code=ok&review=${crypto.randomUUID()}`);
  expect(completed.headers.get('location')).toBe(`/#retry=${id}`);
  expect((await f.callback(pending)).headers.get('location')).toBe('/?error=signin');
  const cancelled = await f.callback(await f.start('', id), 'error=access_denied');
  expect(cancelled.headers.get('location')).toBe('/?error=signin');
});

test('ambiguous cookies cannot complete sign-in or select a desk session; context is not a session', async () => {
  using f = fixture();
  const pending = await f.start();
  const ambiguous = await f.callback(`${pending}; ${pending}`);
  expect(ambiguous.headers.get('location')).toBe('/?error=signin');
  expect(ambiguous.headers.has('set-cookie')).toBe(false);
  const first = await f.login(), peer = await f.login();
  const view = await f.view(first);
  expect(view.context).toBeTruthy();
  expect(JSON.stringify(view)).not.toContain(first.slice(session.length + 1));
  expect(JSON.stringify(view)).not.toContain('provider-session');
  for (const header of [`${first}; ${peer}`, `${peer}; ${first}`, `${first}; ${first}`, pending, `${session}=${view.context}`]) {
    expect((await f.read(header)).status).toBe(401);
  }
  expect((await f.read(`theme=dark; ${first}; ${pending}`)).status).toBe(200);
});

test('a same-site sibling gets no CORS grant, cannot mutate the desk or end the session', async () => {
  using f = fixture();
  const cookie = await f.login();
  const initial = await f.view(cookie);
  const headers = { cookie, Origin: sibling, 'Content-Type': 'application/json', 'X-Loop-Context': initial.context };
  for (const [path, action] of [['/auth/start', 'start'], ['/auth/logout', 'logout'], ['/api/desk', 'desk']]) {
    const options = await f.request(path, { method: 'OPTIONS', headers: { Origin: sibling,
      'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,x-loop-action,x-loop-context' } });
    expect(options.ok).toBe(false);
    const denied = await f.request(path, { method: 'POST', headers: { ...headers, 'X-Loop-Action': action },
      body: JSON.stringify({ action: 'organization', name: 'Unwanted' }) });
    expect(denied.status).toBe(403);
    expect(denied.headers.has('set-cookie')).toBe(false);
  }
  // A simple GET can reach the server; the browser must not be granted access to its response.
  await f.request('/api/desk', { headers: { Origin: sibling, cookie } });
  expect((await f.request(`${sibling}/api/desk`, { headers: { cookie } })).status).toBe(403);
  expect(await f.view(cookie)).toEqual(initial);
});
