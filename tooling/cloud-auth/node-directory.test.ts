import { expect, test } from 'bun:test';
import { bindDirectory } from './node-directory';
import { disposableDirectory } from './node-directory-fixture';

const origin = 'http://127.0.0.1:4130';
const path = '/api/node-services';
const listing = {
  owner: Array(32).fill(1), peer: Array(32).fill(2),
  services: ['loop:node/execution-profile', 'loop:node/clock'].map(id => ({
    key: { id, version: '1.0.0' }, generation: 1, expires_at: Date.now() + 300_000,
  })),
};

test('account directory requires a live session and returns only current public service hints', async () => {
  let calls = 0;
  let current: typeof listing | undefined = {
    ...listing,
    services: listing.services.map(service => ({ ...service, secret: 'hidden', key: { ...service.key, private: true } })),
  };
  const directory = await disposableDirectory(origin, () => { calls++; return current; });
  const read = (cookie = directory.cookie, suffix = '', method = 'GET') =>
    directory.fetch(new Request(origin + path + suffix, { headers: { cookie }, method }));
  try {
    expect((await read('')).status).toBe(401);
    expect((await read(undefined, '?peer=other')).status).toBe(404);
    expect((await read(undefined, '', 'POST')).status).toBe(404);
    expect(calls).toBe(0);
    const response = await read();
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual(listing);
    const [profile, clock] = listing.services;
    current = { ...listing, services: [{ ...profile, expires_at: Date.now() }, clock] };
    expect(await (await read()).json()).toEqual({ ...listing, services: [clock] });
    current = { ...listing, services: [profile, profile] };
    expect((await read()).status).toBe(503);
    current = undefined;
    expect((await read()).status).toBe(403);
    directory.revoke();
    expect((await read()).status).toBe(401);
    expect(calls).toBe(4);
  } finally {
    await directory.close();
  }
});

test('an unrelated tenant or a replacement invitation cannot inherit the original discovery grant', () => {
  const account = { tenant: 'red', principal: 'alice', issuer: 'issuer', subject: 'one', organizationId: 'red-org' };
  const other = { ...account, tenant: 'blue', organizationId: 'blue-org' };
  const grants = new Set([account, other]);
  let calls = 0;
  const discover = bindDirectory({ account, lookup() { calls++; return listing; } }, grants);
  expect(discover(other, Date.now()).status).toBe(403);
  grants.delete(account);
  const replacement = { ...account };
  grants.add(replacement);
  expect(discover(account, Date.now()).status).toBe(403);
  expect(discover(replacement, Date.now()).status).toBe(403);
  expect(calls).toBe(0);
});
