import { expect, test } from 'bun:test';
import { client, identity } from '../../tooling/cloud-auth/node-relay';
import { desktop } from './owner';
import { direct } from './direct';
import { peer, verify } from './peer';
import { artifactDigest, encode, endpoint, offer, submission } from './profile';
import { Builder } from './worker';

test('a missing relay, wrong endpoint, route or expired grant fails before submission', async () => {
  let now = 0;
  const host = desktop(new Builder(':memory:'), () => now);
  try {
    const offline = await peer('relay');
    await expect(offline.connect((await host.pair('relay', offline.pin)).pin)).rejects.toThrow('Relay unavailable');
    const native = await direct(host.port);
    const wrong = await direct(host.port);
    const owner = await host.pair('direct', native.pin);
    await expect(wrong.connect(owner.pin)).rejects.toThrow();
    const other = await direct(host.port);
    await host.pair('direct', other.pin);
    await expect(other.connect(owner.pin)).rejects.toThrow();
    const mismatch = await direct(host.port);
    await expect(mismatch.connect((await host.pair('relay', mismatch.pin)).pin)).rejects.toThrow();
    const late = await direct(host.port);
    const grant = await late.connect((await host.pair('direct', late.pin)).pin);
    now += 300_000;
    await expect(grant.submit()).rejects.toThrow();
    expect(host.status()).toEqual({ status: 'empty' });
    await expect(verify('A'.repeat(52))).rejects.toThrow('Artifact mismatch');
  } finally { await host.close(); }
});

test('revocation, replacement and close invalidate pending pairing', async () => {
  const host = desktop(new Builder(':memory:'));
  const local = await direct(host.port);
  try {
    const pending = host.pair('direct', local.pin);
    host.revoke();
    await expect(pending).rejects.toThrow('Pairing superseded');
    const stale = host.pair('direct', local.pin);
    const current = host.pair('direct', local.pin);
    await expect(stale).rejects.toThrow('Pairing superseded');
    await current;
  } finally {
    const stopping = host.pair('direct', local.pin);
    const closed = host.close();
    await expect(stopping).rejects.toThrow('Pairing superseded');
    await closed;
  }
  await expect(host.pair('direct', local.pin)).rejects.toThrow('Closed');
});

test('even a paired caller cannot change the closure or invoke owner commands', async () => {
  const host = desktop(new Builder(':memory:'));
  try {
    for (const payload of [submission('direct').replace('42', '43'), '"revoke"', '["exec","shell"]']) {
      const local = await identity();
      const owner = await host.pair('direct', encode(local.id));
      const send = await client(local, endpoint(owner.pin), async body => {
        const reply = await fetch('http://127.0.0.1:' + host.port + '/rpc', { method: 'POST', body });
        if (reply.status === 403) throw Error('Denied');
        return reply.text();
      });
      expect(await send(offer('direct'))).toBe(offer('direct'));
      await expect(send(payload)).rejects.toThrow('Denied');
    }
  } finally { await host.close(); }
});

test.skipIf(process.env.LOOP_PAIRED_BUILD_TEST !== '1')('native direct returns one accepted module across retries and new sessions', async () => {
  const host = desktop(new Builder(':memory:'));
  async function connect() {
    const local = await direct(host.port);
    return local.connect((await host.pair('direct', local.pin)).pin);
  }
  try {
    const first = await connect();
    const id = await first.submit();
    expect(host.status()).toMatchObject({ id });
    const second = await connect();
    await expect(first.inspect(id)).rejects.toThrow();
    // A failed signature ends the transport. Repair explicitly.
    const restored = await connect();
    expect(await restored.submit()).toBe(id);
    for (let i = 0; i < 50 && (await restored.inspect(id)).status === 'running'; i++) await Bun.sleep(20);
    expect(await restored.inspect(id)).toEqual({
      status: 'succeeded', usage: 1, digest: artifactDigest, bytes: 39, answer: 42,
    });
    expect(() => host.retry()).toThrow('not claimable');
    host.revoke();
    await expect(restored.inspect(id)).rejects.toThrow();
    await expect(second.inspect(id)).rejects.toThrow();
    expect((await (await connect()).inspect(id)).usage).toBe(1);
  } finally { await host.close(); }
});
