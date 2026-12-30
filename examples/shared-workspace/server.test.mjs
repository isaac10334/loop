import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connect, saveDraft } from './client.mjs';
import { serve } from './server.mjs';
import { seed } from './writer.mjs';

test('membership fences proposals and approvals, including a partly delivered request', async t => {
  const binary = process.env.LOOP_BINARY;
  assert.ok(binary, 'Set LOOP_BINARY to a built Loop CLI');
  const dir = mkdtempSync(join(tmpdir(), 'loop-share-'));
  const store = join(dir, 'project.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  seed(binary, store);
  const session = await serve({ binary, store });
  t.after(() => session.close());
  const { alice, bob } = session.tokens;
  async function post(token, body, expected = 200, extra = {}) {
    const response = await fetch(session.url + '/sync', {
      method: 'POST', headers: {
        authorization: 'Bearer ' + token, 'content-type': 'application/json', ...extra
      },
      body: typeof body === 'string' ? body : JSON.stringify(body)
    });
    assert.equal(response.status, expected);
    const raw = await response.text();
    assert.doesNotMatch(raw, /secret|HIDDEN_SOURCE|studio/);
    return JSON.parse(raw);
  }
  const read = { op: 'read' };
  await post('unknown', read, 403);
  await post(alice, read, 403, { origin: 'https://example.org' });
  await post(alice, 'x'.repeat(33000), 400);
  const { pin } = await post(bob, read);
  const share = { op: 'share', id: crypto.randomUUID(), pin, text: 'Bob' };
  const { variants } = await post(bob, share);
  assert.deepEqual((await post(bob, share)).variants, variants);
  await post(bob, { ...share, text: 'Changed' }, 400);
  const accept = { op: 'accept', id: variants[0].id };
  await post(bob, { ...accept, owner: true, user: 'alice' }, 403);

  // A completed owner read on a second connection separates the two halves.
  const stream = new TransformStream();
  const sender = stream.writable.getWriter();
  const pending = fetch(session.url + '/sync', {
    method: 'POST', headers: { authorization: 'Bearer ' + bob, 'content-type': 'application/json' },
    body: stream.readable, duplex: 'half'
  });
  const bytes = Buffer.from(JSON.stringify({ ...share, id: crypto.randomUUID() }));
  await sender.write(bytes.subarray(0, -1));
  assert.deepEqual((await post(alice, read)).variants, variants);
  session.revoke('bob');
  await sender.write(bytes.subarray(-1));
  await sender.close();
  assert.equal((await pending).status, 403);
  await post(alice, accept, 403);
  const after = await post(alice, read);
  assert.equal(after.pin, pin);
  assert.deepEqual(after.variants, []);
  assert.deepEqual(after.members, ['alice']);

  const loser = { ...share, id: crypto.randomUUID(), text: 'Other' };
  await post(alice, loser);
  const winner = await post(alice, { ...share, text: 'Winner' });
  const id = winner.variants.find(v => v.text === 'Winner').id;
  const result = await post(alice, { op: 'accept', id });
  assert.equal(result.accepted.generation, result.pin);
  await post(alice, loser, 409);
});

test('a new session at a reused origin cannot receive an old private draft', async t => {
  const binary = process.env.LOOP_BINARY;
  const dir = mkdtempSync(join(tmpdir(), 'loop-reopen-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, 'project.db');
  seed(binary, store);
  const first = await serve({ binary, store });
  const read = connect(first.url, first.tokens.bob);
  let desk;
  try {
    desk = saveDraft(await read(null, 'read'), 'private');
  } finally {
    await first.close();
  }
  const second = await serve({ binary, store });
  t.after(() => second.close());
  const next = connect(second.url, second.tokens.bob);
  // Simulate OS port reuse. The base, member and project all still match.
  await assert.rejects(next({ ...desk, origin: second.url }, 'share'));
  assert.deepEqual((await next(null, 'read')).variants, []);
});
