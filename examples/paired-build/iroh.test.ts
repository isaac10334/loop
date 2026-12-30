import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mode, transport } from './iroh';
import { execution } from './owner';
import { peer } from './peer';
import { artifactDigest, splitCode } from './profile';
import { Builder } from './worker';

test('network routes require explicit selection and both pins', () => {
  for (const name of ['', 'relay', 'direct', 'https://example.invalid']) expect(() => mode(name)).toThrow();
  expect(mode('loopback')).toBe('loopback');
  expect(() => splitCode('bad|bad')).toThrow();
  expect(() => splitCode('a'.repeat(64) + '|bad')).toThrow();
});

const binary = process.env.LOOP_PAIRED_IROH;
const trial = test.skipIf(!binary || process.env.LOOP_PAIRED_BUILD_TEST !== '1');

trial('a fresh pinned iroh connection recovers one direct result, without an HTTP listener', async () => {
  const host = execution(new Builder(':memory:'));
  const links: Awaited<ReturnType<typeof transport>>[] = [];
  async function connect() {
    const owner = await transport('owner', binary!, 'loopback');
    links.push(owner);
    const client = await transport('client', binary!, 'loopback');
    links.push(client);
    const local = await peer('direct', wire => client.exchange(wire, owner.ticket));
    const grant = await host.pair('direct', local.pin);
    owner.serve(client.ticket, host.receive).catch(() => owner.close());
    return { session: await local.connect(grant.pin), client };
  }
  try {
    const first = await connect();
    const id = await first.session.submit();
    await first.client.close();
    const { session } = await connect();
    for (let i = 0; i < 20 && (await session.inspect(id)).status === 'running'; i++) await Bun.sleep(50);
    expect(await session.inspect(id)).toEqual({
      status: 'succeeded', usage: 1, digest: artifactDigest, answer: 42, bytes: 39,
    });
    host.revoke();
    await expect(session.inspect(id)).rejects.toThrow();
  } finally {
    await Promise.all(links.map(link => link.close()));
    await host.close();
  }
}, 20000);

trial('controller pipe loss stops a waiting owner without waiting for the peer', async () => {
  const client = await transport('client', binary!, 'loopback');
  const owner = spawn(binary!, ['owner', 'loopback'], { windowsHide: true });
  const exit = once(owner, 'exit');
  try {
    const lines = createInterface({ input: owner.stdout });
    const [line] = await once(lines, 'line');
    expect(JSON.parse(line).ticket).toMatch(/^[a-f0-9]{64}:\d+$/);
    owner.stdin.write(client.ticket + '\n');
    await Bun.sleep(100);
    expect(owner.exitCode).toBeNull();
    owner.stdin.end();
    await Promise.race([exit, Bun.sleep(2000)]);
    expect(owner.exitCode).not.toBeNull();
  } finally {
    owner.kill();
    await client.close();
  }
}, 5000);

trial('wrong iroh peer cannot reach the signed application', async () => {
  const owner = await transport('owner', binary!, 'loopback');
  const client = await transport('client', binary!, 'loopback');
  const other = await transport('client', binary!, 'loopback');
  let received = false;
  try {
    const local = await peer('direct', wire => client.exchange(wire, owner.ticket));
    const target = await peer('direct');
    const stopped = owner.serve(other.ticket, async () => { received = true; return ''; }).catch(() => owner.close());
    await expect(local.connect(target.pin)).rejects.toThrow();
    await stopped;
    expect(received).toBe(false);
  } finally {
    await Promise.all([owner.close(), client.close(), other.close()]);
  }
}, 20000);
