import { expect, test } from 'bun:test';
import { client, identity, server } from './node-relay';

test('relay authenticates both endpoints and dispatches ordered requests once', async () => {
  const caller = await identity(), owner = await identity();
  expect(caller.privateKey.extractable).toBe(false);
  expect(owner.privateKey.extractable).toBe(false);
  const calls: string[] = [];
  const receive = await server(owner, caller.id, async payload => {
    calls.push(payload);
    return payload.toUpperCase();
  });
  const requests: string[] = [];
  const send = await client(caller, owner.id, async wire => {
    requests.push(wire);
    return receive(wire);
  });
  const first = send('one');
  await expect(send('overlap')).rejects.toThrow();
  expect(await first).toBe('ONE');
  expect(await send('two')).toBe('TWO');
  await expect(receive(requests[0])).rejects.toThrow();
  await expect(server(owner, caller.id, async x => x)).rejects.toThrow();
  expect(calls).toEqual(['one', 'two']);
});

test('missing relay, mismatched pins and malformed requests cannot reach dispatch', async () => {
  for (const fault of ['absent', 'caller', 'owner', 'tamper', 'oversize', 'wire']) {
    const caller = await identity(), owner = await identity(), other = await identity();
    let calls = 0;
    const receive = await server(owner, fault === 'caller' ? other.id : caller.id, async () => {
      calls++;
      return 'reply';
    });
    const send = await client(caller, fault === 'owner' ? other.id : owner.id,
      fault === 'absent' ? undefined : async wire => {
        if (fault === 'tamper') return receive(wire.replace('request', 'rewritten'));
        if (fault === 'wire') return receive(wire + ' '.repeat(65536));
        return receive(wire);
      });
    await expect(send(fault === 'oversize' ? 'é'.repeat(4097) : 'request')).rejects.toThrow();
    expect(calls).toBe(0);
  }
});

test('a substituted, altered or lost reply closes the client without retry', async () => {
  for (const fault of ['substitute', 'tamper', 'lost']) {
    const caller = await identity(), owner = await identity();
    let calls = 0;
    const receive = await server(owner, caller.id, async () => {
      calls++;
      return 'result';
    });
    const send = await client(caller, owner.id, async wire => {
      const reply = await receive(wire);
      if (fault === 'lost') throw Error('disconnected');
      return fault === 'substitute' ? wire : reply.replace('result', 'changed');
    });
    await expect(send('read')).rejects.toThrow();
    await expect(send('retry')).rejects.toThrow();
    expect(calls).toBe(1);
  }
});
