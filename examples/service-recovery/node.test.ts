import { expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Service } from './service.js';
import { startNode } from './node.js';

function compile(revision: string) {
  const file = join(import.meta.dir, '../workbench/spillway', `flow-${revision}.wat`);
  const result = Bun.spawnSync(['wasm-tools', 'parse', file], { timeout: 10000 });
  if (!result.success) throw Error(result.stderr.toString());
  return result.stdout;
}

async function call(endpoint: string, handle: string, path = 'health', keepalive = true) {
  const response = await fetch(endpoint + path, {
    method: path === 'health' ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + handle },
    keepalive, redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  return response.status;
}

test.skipIf(process.env.LOOP_SERVICE_TEST !== '1')('recover the private gate on loopback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'loop-gate-'));
  const path = join(root, 'gate.sqlite');
  const nodes: Awaited<ReturnType<typeof startNode>>[] = [];
  async function install(...args: Parameters<typeof startNode>) {
    const node = await startNode(...args);
    nodes.push(node);
    return node;
  }
  try {
    const original = compile('original');
    const update = compile('v1');
    const initial = { listen: true, revision: 'original', expected: null } as const;
    await expect(install(path, { ...initial, listen: false }, original)).rejects.toThrow('disabled');
    expect(existsSync(path)).toBe(false);
    const first = await install(path, initial, original);
    const alice = first.grant('alice');
    const { endpoint, component } = first.inspect();
    expect(endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(first.inspect()).toMatchObject({ imports: [], entry: 'invoke-v1', component: Bun.SHA256.hash(original, 'hex') });
    expect(await call(endpoint, alice)).toBe(204);
    expect(await call(endpoint, '', 'transfer/start/bob/1')).toBe(403);
    expect(await call(endpoint, alice, 'revoke')).toBe(404);
    // Signal immediately before the worker call, keeping real authorization,
    // Component execution and SQLite commit. Drain while the handler is pending.
    const ready = Promise.withResolvers<void>();
    const reconcile = Service.prototype.reconcile;
    const probe = spyOn(Service.prototype, 'reconcile').mockImplementationOnce(function (this: Service, ...args) {
      const outcome = reconcile.apply(this, args);
      ready.resolve();
      return outcome;
    });
    const transfer = call(endpoint, alice, 'transfer/start/bob/1');
    try {
      await Promise.race([ready.promise, transfer.then(() => { throw Error('missed handoff'); })]);
      expect(first.inspect().active).toBe(true);
      const drained = first.drain();
      expect(() => first.grant('alice')).toThrow('draining');
      expect(await transfer).toBe(204);
      await drained;
    } finally {
      probe.mockRestore();
    }
    const { component: persisted, ...checkpoint } = Service.recover(path, 'gate');
    expect(persisted).toBe(component);
    expect(checkpoint).toEqual({ epoch: 1, owner: 'bob', version: 1 });
    // An existing keep-alive connection may receive a denial or be closed.
    expect(await call(endpoint, alice).catch(() => 503)).toBe(503);
    await expect(call(endpoint, alice, 'health', false)).rejects.toThrow();

    const second = await install(path, { ...initial, expected: checkpoint }, original);
    const live = second.inspect();
    expect(live.checkpoint).toEqual({ ...checkpoint, epoch: 2 });
    expect(await call(live.endpoint, alice)).toBe(403);
    const bob = second.grant('bob');
    const candidate = { listen: true, revision: 'v1', expected: live.checkpoint } as const;
    await expect(install(path, candidate, original)).rejects.toThrow('unapproved');
    await expect(install(path, { ...candidate, expected: checkpoint }, update)).rejects.toThrow('stale checkpoint');
    const outdated = { ...live.checkpoint, version: 0 };
    await expect(install(path, { ...candidate, expected: outdated }, update)).rejects.toThrow('stale checkpoint');
    expect(second.inspect()).toEqual(live);
    expect(await call(live.endpoint, bob)).toBe(204);

    const third = await install(path, candidate, update);
    const next = third.inspect();
    expect(next.component).not.toBe(component);
    expect(await call(live.endpoint, bob, 'transfer/stale/alice/2')).toBe(403);
    const fresh = third.grant('bob');
    expect(await call(next.endpoint, fresh, 'transfer/back/alice/1')).toBe(409);
    expect(await call(next.endpoint, fresh, 'transfer/back/alice/2')).toBe(204);
    third.revoke('bob');
    expect(await call(next.endpoint, fresh)).toBe(403);
    const rollback = await install(path, { ...initial, expected: third.inspect().checkpoint }, original);
    const restored = rollback.inspect();
    expect(restored.component).toBe(component);
    expect(restored.checkpoint).toEqual({ epoch: 4, version: 2, owner: 'alice' });
    expect(() => rollback.grant('bob')).toThrow('denied');
    const renewed = rollback.grant('alice');
    expect(await call(restored.endpoint, renewed, 'transfer/start/bob/1')).toBe(204);
    expect(await call(restored.endpoint, renewed, 'transfer/start/bob/0')).toBe(403);
    expect(rollback.inspect().checkpoint.version).toBe(2);
    expect(await call(restored.endpoint, renewed, 'transfer/new/carol/1')).toBe(204);
    expect(rollback.inspect().checkpoint).toEqual({ epoch: 4, version: 3, owner: 'carol' });
  } finally {
    await Promise.all(nodes.map(node => node.drain()));
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);
