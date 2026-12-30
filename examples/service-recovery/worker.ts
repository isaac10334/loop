import assert from 'node:assert/strict';
import { readSync, writeSync } from 'node:fs';
import { Service } from './service.js';

const [, , path, endpoint, pause] = Bun.argv;
const service = new Service(path, 'locker', endpoint, pause ? 'create' : 'resume');
try {
  if (pause) {
    const handle = service.grant('alice');
    service.transfer(handle, 'move', 'bob', phase => {
      if (phase !== pause) return;
      // Harness-only signal. Block inside the call without sending its reply.
      writeSync(1, JSON.stringify({ phase, handle }) + '\n');
      readSync(0, Buffer.alloc(1), 0, 1, null);
      throw new Error('expected process termination');
    });
    throw new Error('missed checkpoint');
  }

  const stale = await Bun.stdin.text();
  const alice = service.grant('alice');
  const bob = service.grant('bob');
  assert.notEqual(stale, alice);
  assert.throws(() => service.inspect(stale), /invalid handle/);
  assert.throws(() => service.transfer(stale, 'move', 'bob'), /invalid handle/);
  const outcome = service.reconcile(alice, 'move', 'bob');
  const initial = service.inspect(bob);
  if (outcome === 'absent') assert.equal(service.transfer(alice, 'move', 'bob'), 'committed');
  assert.equal(service.reconcile(alice, 'move', 'bob'), 'committed');
  writeSync(1, JSON.stringify({ outcome, initial, final: service.inspect(bob) }));
} finally {
  service.close();
}
