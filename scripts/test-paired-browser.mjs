// Run with Node, playwright-core, Chrome, Bun and the paired_owner example.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const source = execFileSync('bun', ['build', 'tooling/cloud-auth/node-relay.ts', '--target=browser'], { encoding: 'utf8' });
const browser = await chromium.launch({ channel: 'chrome', args: [
  '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
] });
const host = spawn('bun', ['scripts/paired-fixture.mjs', process.argv[2] || 'target/debug/examples/paired_owner'],
  { stdio: ['pipe', 'pipe', 'inherit'] });
const lines = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
async function control(line) {
  if (line) host.stdin.write(line + '\n');
  const result = await lines.next();
  if (result.done) throw Error('Fixture exited early');
  return JSON.parse(result.value);
}
const timeout = setTimeout(() => { host.stdin.end(); void browser.close(); }, 45000);
try {
  const { origin, owner } = await control();
  const page = await browser.newPage({ serviceWorkers: 'block' });
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1'
    ? route.continue() : route.abort());
  await page.goto(origin);
  const peer = await page.evaluate(async source => {
    const module = await import(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
    window.local = await module.identity();
    window.client = module.client;
    return local.id;
  }, source);
  // The controller exchanges full pins privately before consulting the account.
  const { cookie, relay } = await control(JSON.stringify([peer, owner]));
  const discover = () => page.evaluate(async () => {
    const response = await fetch('/api/node-services');
    return { status: response.status, body: await response.text() };
  });
  assert.equal((await discover()).status, 401);
  const [name, value] = cookie.split('=');
  await page.context().addCookies([{ name, value, domain: '127.0.0.1', path: '/', httpOnly: true, secure: true, sameSite: 'Strict' }]);
  const { status, body } = await discover();
  assert.equal(status, 200);
  const listing = JSON.parse(body);
  assert.deepEqual(listing.owner, owner);
  assert.deepEqual(listing.peer, peer);
  assert.deepEqual(listing.services.map(s => s.key.id), ['loop:node/execution-profile', 'loop:node/clock']);
  const counts = await page.evaluate(async ({ owner, relay }) => {
    const missing = await client(local, owner);
    try { await missing('probe'); } catch (error) {
      if (error.message !== 'Relay unavailable') throw error;
      window.bytes = { sent: 0, received: 0 };
      window.exchange = await client(local, owner, async wire => {
        bytes.sent += new TextEncoder().encode(wire).length;
        const response = await fetch(relay, { method: 'POST', body: wire, credentials: 'omit', redirect: 'error' });
        if (!response.ok) throw Error('Relay failed');
        const result = await response.arrayBuffer();
        bytes.received += result.byteLength;
        return new TextDecoder().decode(result);
      });
      return bytes;
    }
    throw Error('Unexpected direct fallback');
  }, { owner, relay });
  assert.deepEqual(counts, { sent: 0, received: 0 });
  const rpc = request => page.evaluate(async r => JSON.parse(await exchange(JSON.stringify(r))), request);
  const open = index => rpc({ Open: { listing, index } });
  // A signed peer cannot invoke the private controller's withdrawal command.
  assert.deepEqual(await rpc('withdraw'), { Err: 'Denied' });
  let previous;
  for (const [index, expected] of ['wasm32-wasip2;slots=1', '42'].entries()) {
    const { Ok: stream } = await open(index);
    assert.equal(stream, index + 1);
    const send = frame => rpc({ Send: { stream, frame } });
    const finish = question_id => send({ Finish: { question_id, release_result_caps: false } });
    const cap = (await send({ Bootstrap: { question_id: 0 } })).Ok.Return.body.Results.Capability.SenderHosted;
    assert.deepEqual(cap.key, listing.services[index].key);
    assert.deepEqual(await finish(0), { Ok: null });
    const read = { Call: { question_id: 1, target: { ImportedCap: cap.export_id }, method: 'read', payload: [], cap_arg: null } };
    if (previous) {
      assert.deepEqual(await rpc(previous), { Err: 'Denied' });
      assert.equal(await control('revoke'), true);
      assert.equal((await discover()).status, 401);
    }
    const result = (await send(read)).Ok.Return.body.Results.Bytes;
    assert.equal(Buffer.from(result).toString(), expected);
    assert.deepEqual(await finish(1), { Ok: null });
    if (!index) {
      assert.deepEqual(await send({ Release: { export_id: cap.export_id, reference_count: 1 } }), { Ok: null });
      previous = { Send: { stream, frame: read } };
    } else {
      assert.equal(await control('withdraw'), 1);
      assert.deepEqual(await send(read), { Err: 'Revoked' });
      assert.deepEqual(await open(index), { Err: 'Revoked' });
    }
  }
  // A fresh explicit read grant can outlive account access. Drop its transport
  // while a reference is outstanding. The local offer remains available.
  const { Ok: stream } = await open(0);
  const send = frame => rpc({ Send: { stream, frame } });
  const cap = (await send({ Bootstrap: { question_id: 0 } })).Ok.Return.body.Results.Capability.SenderHosted;
  assert.deepEqual(cap.key, listing.services[0].key);
  assert.deepEqual(await send({ Finish: { question_id: 0, release_result_caps: false } }), { Ok: null });
  const { sent, received } = await page.evaluate(() => bytes);
  assert.deepEqual(await control('offline'), [listing.services[0]]);
  await assert.rejects(send({ Call: { question_id: 1, target: { ImportedCap: cap.export_id },
    method: 'read', payload: [], cap_arg: null } }), /Failed to fetch/);
  const hops = await control('stop');
  assert.deepEqual(hops, { toOwner: sent, toPeer: received, ownerToRelay: received, peerToRelay: sent });
  console.log({ chrome: browser.version(), owner: Buffer.from(owner).toString('hex'), peer: Buffer.from(peer).toString('hex'),
    accountListingBytes: Buffer.byteLength(body), noRelayBytes: 0, ...hops });
} finally {
  clearTimeout(timeout);
  host.stdin.end();
  await browser.close();
}
