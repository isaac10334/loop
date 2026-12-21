import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {reader} from './reader.mjs';

const origin = 'https://isaac10334.github.io';
const list = '/api/v1/featured-kits';
const bytes = 'test';
const digest = createHash('sha256').update(bytes).digest('hex');
const path = `${list}/${digest}`;
const listing = {schema: 1, kits: [{packageSha256: digest, sizeBytes: bytes.length}]};
const service = reader(listing);
const request = (route, init) => new Request(`https://example.invalid${route}`, init);

test('only approved anonymous routes reach the asset binding', async () => {
  for (const route of ['/', '/healthz', '/dashboard', '/api/v1/kits', `/${digest}`, `${list}?x=1`,
    `${list}/${'f'.repeat(64)}`, `${path}/extra`]) {
    assert.equal((await service.fetch(request(route))).status, 404);
  }
  for (const init of [{method: 'POST'}, {method: 'HEAD'}, ...['cookie', 'authorization', 'range',
    'x-loop-admin-token', 'origin'].map(key => ({headers: {[key]: 'untrusted'}}))]) {
    const res = await service.fetch(request(path, init));
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  }
});

test('serve a pinned snapshot with exact Marketplace CORS and no credentials', async () => {
  assert.deepEqual(await (await service.fetch(request(list))).json(), listing);
  assert.deepEqual(await (await service.fetch(request('/api/v1/featured'))).json(), {schema: 1, entries: []});
  const res = await service.fetch(request(path, {headers: {origin}}), {ASSETS: {fetch(req) {
    assert.equal(new URL(req.url).pathname, `/${digest}`);
    assert.equal(req.headers.has('origin'), false);
    return new Response(bytes);
  }}});
  assert.equal(res.headers.get('access-control-allow-origin'), origin);
  assert.equal(res.headers.get('access-control-allow-credentials'), null);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.equal(await res.text(), bytes);
});

test('missing, truncated and same-length corrupted assets fail closed', async () => {
  for (const asset of [new Response(null, {status: 404}), new Response('x'), new Response('fail')]) {
    const res = await service.fetch(request(path), {ASSETS: {fetch: () => asset}});
    assert.equal(res.status, 503);
    assert.equal(await res.text(), '');
  }
});
