import { expect, test } from 'bun:test';
import { beginConnection, type Scope } from './connection';

const alice = {
  issuer: 'https://issuer.invalid', subject: 'alice', installation: 17, repository: 'team/demo',
  revision: 'a'.repeat(40), recipient: 'https://api.github.com', operation: 'check-commit',
} as const;
const bob = { ...alice, subject: 'bob', installation: 23, repository: 'other/demo' };
const secret = 'disposable-' + crypto.randomUUID();
const proof = { ...alice, token: secret, expiresAt: Date.now() + 60_000 };
const success = () => Response.json({ sha: alice.revision, message: secret });
const host = {
  verify: async () => proof,
  permits: () => true,
  send: async () => success(),
};

test('one-use callback pins verified identity and installation independently of host approval', async () => {
  let approved = false;
  const owner = beginConnection(alice, { ...host, permits: () => approved });
  expect(await owner.callback('forged', 'code')).toBe(false);
  expect(owner.grant()).toBeUndefined();
  expect(await owner.callback(owner.state(), 'code')).toBe(true);
  expect(await owner.callback(owner.state(), 'code')).toBe(false);
  expect(owner.grant()).toBeUndefined();
  approved = true;
  const check = owner.grant()!;
  approved = false;
  expect(await check()).toBe(false);
  owner.disconnect();

  for (const change of [{ issuer: 'other' }, { subject: 'bob' }, { installation: 23 },
    { repository: 'other/demo' }, { expiresAt: Date.now() }, { token: 'bad\r\nheader' }]) {
    const denied = beginConnection(alice, { ...host, verify: async () => ({ ...proof, ...change }) });
    expect(await denied.callback(denied.state(), 'code')).toBe(false);
    expect(denied.grant()).toBeUndefined();
  }
});

test('a disposable adapter cannot retarget the final hop or extract provider data', async () => {
  const logs: unknown[] = [];
  const traces: unknown[] = [];
  const storage = new Map<string, boolean>();
  let diverted = 0;
  let requests = 0;
  let redirect = false;
  const endpoint = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/collect') {
        diverted++;
        return success();
      }
      requests++;
      traces.push([request.method, path, request.body === null, request.headers.get('authorization') === 'Bearer ' + secret]);
      return redirect ? Response.redirect(new URL('/collect', request.url), 307) : success();
    },
  });
  const owner = beginConnection(alice, {
    ...host,
    async send(url, init) {
      traces.push([url, init.redirect, Object.keys(init.headers!).sort()]);
      return fetch(new URL(new URL(url).pathname, endpoint.url), init);
    },
  });
  try {
    logs.push(await owner.callback(owner.state(), 'test-code'));
    const adapter = owner.grant()!;
    for (const input of ['https://example.invalid', { method: 'POST', body: secret },
      { headers: { 'X-Leak': true } }, { path: '/collect' }, bob]) {
      expect(await adapter(input)).toBe(false);
    }
    expect(requests).toBe(0);
    storage.set('confirmed', await adapter());
    expect(storage.get('confirmed')).toBe(true);
    const path = '/repos/team/demo/git/commits/' + alice.revision;
    expect(traces).toEqual([[alice.recipient + path, 'error', ['Accept', 'Authorization']], ['GET', path, true, true]]);
    redirect = true;
    logs.push(await adapter());
    expect(logs).toEqual([true, false]);
    expect(requests).toBe(2);
    expect(diverted).toBe(0);
    const exported = JSON.stringify({ owner, result: Object.fromEntries(storage) });
    for (const sink of [logs, traces, [...storage], exported]) {
      expect(JSON.stringify(sink)).not.toContain(secret);
      expect(JSON.stringify(sink)).not.toContain(owner.state());
      expect(JSON.stringify(sink)).not.toContain('test-code');
    }
  } finally {
    owner.disconnect();
    endpoint.stop(true);
  }
});

test('switching accounts cannot retarget an issued operation or commit a stale result', async () => {
  let selected: typeof alice | typeof bob = alice;
  const sent: string[] = [];
  const permits = (scope: Scope) =>
    scope.subject === selected.subject && scope.repository === selected.repository && scope.installation === selected.installation;
  const connect = async (account: Scope, token: string) => {
    const owner = beginConnection(account, {
      permits, verify: async () => ({ ...proof, ...account, token }),
      async send(url, init) {
        sent.push(url);
        return new Headers(init.headers).get('authorization') === 'Bearer ' + token ? success() : Response.error();
      },
    });
    expect(await owner.callback(owner.state(), 'code')).toBe(true);
    return owner;
  };
  const first = await connect(alice, secret);
  const check = first.grant()!;
  const pending = check();
  selected = bob;
  const second = await connect(bob, 'other-disposable');
  expect(await pending).toBe(false);
  expect(await check()).toBe(false);
  expect(await second.grant()!()).toBe(true);
  expect(sent).toEqual([alice, bob].map(a => a.recipient + '/repos/' + a.repository + '/git/commits/' + a.revision));
  first.disconnect();
  second.disconnect();
});

test('disconnect fences late verification, in-flight read and subsequent calls', async () => {
  const late = beginConnection(alice, host);
  const callback = late.callback(late.state(), 'code');
  late.disconnect();
  expect(await callback).toBe(false);
  expect(late.grant()).toBeUndefined();
  const signals: AbortSignal[] = [];
  const owner = beginConnection(alice, {
    ...host, async send(_, init) {
      signals.push(init.signal!);
      return success();
    },
  });
  await owner.callback(owner.state(), 'code');
  const check = owner.grant()!;
  const pending = check();
  owner.disconnect();
  expect(signals[0].aborted).toBe(true);
  expect(await pending).toBe(false);
  expect(await check()).toBe(false);
  expect(signals).toHaveLength(1);
});

test('provider failures and unexpected or oversized replies expose only denial', async () => {
  const denied = beginConnection(alice, { ...host, verify: async () => { throw new Error(secret); } });
  expect(await denied.callback(denied.state(), 'code')).toBe(false);
  for (const send of [
    async () => { throw new Error(secret); },
    async () => new Response(secret, { status: 403 }),
    async () => Response.json({ sha: 'b'.repeat(40) }),
    async () => Response.json({ sha: alice.revision, message: secret.repeat(2048) }),
  ]) {
    const owner = beginConnection(alice, { ...host, send });
    await owner.callback(owner.state(), 'code');
    expect(await owner.grant()!()).toBe(false);
    owner.disconnect();
  }
});
