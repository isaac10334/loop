import { expect, spyOn, test } from 'bun:test';
import childProcess, { type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { transport, TransportError, type TransportOptions } from './iroh';

const ticket = 'a'.repeat(64) + ':1234';
const remote = 'b'.repeat(64) + ':4321';
const ready = 'console.log(' + JSON.stringify(JSON.stringify({ ticket })) + ');';

// The trusted fake has no network dependencies and deliberately hangs until
// killed. Scope the spy to the synchronous spawn, even during concurrent abort.
function fixture(script: string, options: TransportOptions = {}, role: 'client' | 'owner' = 'client') {
  const original = childProcess.spawn;
  let child!: ChildProcessWithoutNullStreams;
  const spy = spyOn(childProcess as { spawn: (path: string) => ChildProcessWithoutNullStreams }, 'spawn').mockImplementation(() => {
    child = original(process.execPath, ['-e', script + '; setInterval(() => {}, 10000);'], { windowsHide: true });
    return child;
  });
  try {
    const pending = transport(role, 'unused', 'loopback', { quiet: true, startupMs: 2000, ...options });
    return { child, pending };
  } finally { spy.mockRestore(); }
}

function exited(child: ChildProcessWithoutNullStreams) {
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
}

test('a missing helper or missing or malformed code fails safely and tears down the child', async () => {
  await expect(transport('client', 'no-such-paired-build-helper.exe', 'loopback')).rejects.toThrow(TransportError);
  for (const [script, message] of [
    ['process.exit(0)', 'before returning a pairing code'],
    ['console.log("not json")', 'invalid pairing code'],
    ['console.log(JSON.stringify({ticket:"' + ticket.slice(0, 65) + '99999"}))', 'invalid pairing code'],
  ]) {
    const { child, pending } = fixture(script);
    await expect(pending).rejects.toThrow(message);
    exited(child);
  }
});

test('an error before spawn needs no close event to release the pipes', async () => {
  const stub = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const spy = spyOn(childProcess as { spawn: (path: string) => ChildProcessWithoutNullStreams }, 'spawn')
    .mockReturnValue(stub as unknown as ChildProcessWithoutNullStreams);
  const link = transport('client', 'unused', 'loopback');
  spy.mockRestore();
  stub.emit('error', Error('private path'));
  await expect(link).rejects.toThrow('Could not start');
  expect([stub.stdin, stub.stdout, stub.stderr].every(stream => stream.destroyed)).toBe(true);
});

test('startup timeout and cancellation terminate a silent helper', async () => {
  const before = process.listenerCount('exit');
  const stall = fixture('', { startupMs: 100 });
  await expect(stall.pending).rejects.toThrow('timed out starting');
  exited(stall.child);
  const controller = new AbortController();
  const waiting = fixture('', { signal: controller.signal });
  controller.abort();
  await expect(waiting.pending).rejects.toThrow('cancelled');
  exited(waiting.child);
  await expect(transport('client', 'unused', 'loopback', { signal: controller.signal })).rejects.toThrow('cancelled');
  expect(process.listenerCount('exit')).toBe(before);
});

test('first exchange and later unanswered calls have distinct errors and cannot be retried', async () => {
  for (const first of [true, false]) {
    const response = first ? '' : 'process.stdin.once("data", () => console.log("first reply"));';
    const { child, pending } = fixture(ready + response, { exchangeMs: 200 });
    const link = await pending;
    try {
      if (!first) expect(await link.exchange('offer', remote)).toBe('first reply');
      const message = first ? 'Pairing timed out' : 'did not reply in time';
      await expect(link.exchange('request', remote)).rejects.toThrow(message);
      await expect(link.exchange('retry', remote)).rejects.toThrow(message);
      expect(link.reason).toBeInstanceOf(TransportError);
      exited(child);
    } finally { await Promise.all([link.close(), link.close()]); }
  }
});

test('expiry interrupts an owner awaiting the next request', async () => {
  const { pending, child } = fixture(ready, { lifetimeMs: 500 }, 'owner');
  const link = await pending;
  await expect(link.serve(remote, async () => '')).rejects.toThrow('expired');
  await link.done;
  expect(link.reason?.message).toContain('expired');
  exited(child);
});

test('a disconnect is distinct from a timeout and abort interrupts a pending exchange', async () => {
  for (const abort of [true, false]) {
    const controller = new AbortController();
    const { child, pending } = fixture(ready, { signal: controller.signal });
    const link = await pending;
    const request = link.exchange('offer', remote);
    if (abort) controller.abort();
    else child.kill();
    await expect(request).rejects.toThrow(abort ? 'cancelled' : 'disconnected');
    await link.close();
    exited(child);
  }
});

test('quiet mode exposes only validated path metrics', async () => {
  const receipt = { route: 'loopback', selected: 'ip', sent: 150, received: 120 };
  const records: unknown[] = [];
  const seen = Promise.withResolvers<void>();
  const diagnostic = { ...receipt, exchange: 1 };
  const messages = ['unrelated', { ...diagnostic, route: 'relay' }, { ...diagnostic, selected: 'relay' },
    { ...diagnostic, sent: -1 }, { ...diagnostic, received: 1.5 }, { ...diagnostic, exchange: 0 },
    { ...diagnostic, extra: 'private' }];
  const script = 'for (const entry of ' + JSON.stringify(messages) + ') console.error(JSON.stringify(entry));';
  const { pending } = fixture(ready + script, { onPath: record => { records.push(record); seen.resolve(); } });
  const link = await pending;
  try {
    await Promise.race([seen.promise, Bun.sleep(500)]);
    expect(records).toEqual([receipt]);
  } finally { await link.close(); }
});
