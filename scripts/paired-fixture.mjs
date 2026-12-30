// Private control pipe from test-paired-browser. No network pairing endpoint.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { identity, server } from '../tooling/cloud-auth/node-relay.ts';
import { disposableDirectory } from '../tooling/cloud-auth/node-directory-fixture.ts';

const owner = await identity();
const commands = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const host = spawn(process.argv[2], [], { stdio: ['pipe', 'pipe', 'inherit'] });
const lines = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
async function command(value) {
  host.stdin.write(JSON.stringify(value) + '\n');
  return JSON.parse((await lines.next()).value);
}
const bytes = { toOwner: 0, toPeer: 0, ownerToRelay: 0, peerToRelay: 0 };
const path = '/' + crypto.randomUUID();
const serve = fetch => Bun.serve({ hostname: '127.0.0.1', port: 0, maxRequestBodySize: 65536, fetch });
const deny = () => new Response(null, { status: 403 });
let account, listing, receive, relay, destination;
const site = serve(request => {
  const url = new URL(request.url);
  if (url.origin !== origin || request.method !== 'GET') return deny();
  if (url.pathname === '/') return new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } });
  if (account && url.pathname === '/api/node-services') return account.fetch(request);
  return deny();
});
const origin = site.url.origin;
const reply = value => console.log(JSON.stringify(value));
try {
  reply({ origin, owner: owner.id });
  const [peer, pin] = JSON.parse((await commands.next()).value);
  listing = await command([owner.id, peer, pin]);
  account = await disposableDirectory(origin, () => listing);
  receive = await server(owner, peer, async payload => JSON.stringify(await command({ request: JSON.parse(payload) })));
  destination = serve(async request => {
    if (request.method !== 'POST' || new URL(request.url).pathname !== path || request.headers.has('cookie')) return deny();
    const wire = await request.text();
    bytes.toOwner += Buffer.byteLength(wire);
    const result = await receive(wire);
    bytes.ownerToRelay += Buffer.byteLength(result);
    return new Response(result);
  });
  relay = serve(async request => {
    if (request.headers.get('origin') !== origin || request.headers.has('cookie') ||
        request.method !== 'POST' || new URL(request.url).pathname !== path) return deny();
    const body = await request.arrayBuffer();
    bytes.peerToRelay += body.byteLength;
    const response = await fetch(new URL(path, destination.url), { method: 'POST', body, redirect: 'error' });
    if (!response.ok) return deny();
    const result = await response.arrayBuffer();
    bytes.toPeer += result.byteLength;
    return new Response(result, { headers: { 'Access-Control-Allow-Origin': origin } });
  });
  reply({ cookie: account.cookie, relay: new URL(path, relay.url).href });
  if ((await commands.next()).value !== 'revoke') throw Error('Expected account removal');
  account.revoke();
  reply(true);
  if ((await commands.next()).value !== 'withdraw') throw Error('Expected service removal');
  listing = await command('withdraw');
  reply(listing.services.length);
  if ((await commands.next()).value !== 'offline') throw Error('Expected relay outage');
  relay.stop(true);
  // The transport owner signals loss explicitly. HTTP has no persistent stream.
  listing = await command('disconnect');
  reply(listing.services);
  if ((await commands.next()).value !== 'stop') throw Error('Expected shutdown');
  host.stdin.end('"stop"\n');
  const code = await new Promise(resolve => host.once('exit', resolve));
  if (code !== 0) throw Error('Owner failed');
  reply(bytes);
} finally {
  site.stop(true);
  relay?.stop(true);
  destination?.stop(true);
  await account?.close();
  if (host.exitCode === null) host.kill();
  await commands.return();
}
