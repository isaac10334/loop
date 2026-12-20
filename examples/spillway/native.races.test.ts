import { test, expect } from 'bun:test';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createHash } from 'node:crypto';
import { follow } from './native.js';
import { initial, step } from './basin.js';
import { fieldDigest } from './bridge.js';
import type { Head, Operation } from './ledger.js';

function deferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function within<T>(p: Promise<T>, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('test timeout')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const world = 'a'.repeat(32);
const ticket = { origin: 'http://127.0.0.1:12345', world, generation: 1, invitation: 'b'.repeat(64) };
const state0 = initial();
const state1 = step(state0, { kind: 'dig', slot: 3 });
const head = (revision: number, state = state0): Head => ({
  world,
  generation: 1,
  revision,
  state,
  digest: String(revision).repeat(64),
  rules: 1,
});

// The actual follow stream parser and writer run against this local in-memory child.
// No process, native executable, socket, or global substitution is involved.
class Child extends EventEmitter {
  stdout = new PassThrough();
  stdin: Writable;
  messages: any[] = [];
  kills = 0;
  ended = deferred();
  constructor(
    readonly onMessage: (m: any) => void = () => {},
    readonly exitOnEnd = true,
  ) {
    super();
    this.stdin = new Writable({
      write: (chunk, _encoding, cb) => {
        for (const line of chunk.toString().trim().split('\n')) {
          const msg = JSON.parse(line);
          this.messages.push(msg);
          this.onMessage(msg);
          this.emit('message', msg);
        }
        cb();
      },
      final: (cb) => {
        this.ended.resolve();
        if (this.exitOnEnd) queueMicrotask(() => this.stop());
        cb();
      },
    });
  }
  emitMessage(m: unknown) {
    this.stdout.write(JSON.stringify(m) + '\n');
  }
  present(h: Head) {
    const m = this.messages.find((x) => x.kind === 'snapshot' && x.revision === h.revision);
    if (!m) throw Error('no snapshot');
    this.emitMessage({
      event: 'presented',
      kind: 'snapshot',
      revision: h.revision,
      payloadSha256: createHash('sha256').update(Uint8Array.from(m.payload)).digest('hex'),
      scene: { meshSha256: fieldDigest(h.state), pages: 64 },
      upload: { drawCount: 64, field: { descriptorBytes: 1 } },
      cpuFrameUs: 1,
    });
  }
  stop() {
    this.stdout.end();
    this.emit('exit', 0);
  }
  kill() {
    this.kills++;
    this.stop();
    return true;
  }
}
function start(child: Child, service: any, controller: AbortController, hooks: any = {}) {
  return follow(ticket, 'synthetic', '.', controller.signal, hooks, {
    connect: (async () => service) as any,
    spawn: (() => child) as any,
  });
}

test('a full match refuses an edit before dispatch, never offering an invalid recovery code', async () => {
  const h = head(4096),
    child = new Child(),
    ready = deferred();
  let attempts = 0;
  const result = start(
    child,
    {
      role: 'bank',
      initial: h,
      read: async () => h,
      apply: async () => {
        attempts++;
        throw Error('lost response');
      },
      lookup: async () => null,
    },
    new AbortController(),
    { presented: () => ready.resolve() },
  );
  await Promise.resolve();
  child.present(h);
  await within(ready.promise);
  child.emitMessage({ event: 'intent', base: 4096, payload: [3, 0] });
  await expect(within(result)).rejects.toThrow('E_CAPACITY');
  expect(attempts).toBe(0);
});

test('read held across intent cannot publish newer target before resolving queued edit', async () => {
  const readEntered = deferred(),
    releaseRead = deferred<Head>(),
    applyEntered = deferred<Operation>(),
    releaseApply = deferred(),
    frame1 = deferred();
  const submitted = deferred(),
    presented0 = deferred(),
    presented1 = deferred();
  const ops: Operation[] = [];
  let reads = 0;
  const service = {
    role: 'bank',
    initial: head(0),
    read: () => {
      if (++reads === 1) {
        readEntered.resolve();
        return releaseRead.promise;
      }
      return Promise.resolve(head(1, state1));
    },
    apply: async (op: Operation) => {
      ops.push(op);
      applyEntered.resolve(op);
      await releaseApply.promise;
      throw Error('E_STALE');
    },
    lookup: async () => {
      throw Error('unexpected lookup');
    },
  };
  const child = new Child((m) => {
      if (m.kind === 'snapshot' && m.revision === 1) frame1.resolve();
    }),
    abort = new AbortController();
  const result = start(child, service, abort, {
    submitting: () => submitted.resolve(),
    presented: (e: any) => (e.revision === 0 ? presented0 : presented1).resolve(),
  });
  await Promise.resolve();
  child.present(head(0));
  await within(presented0.promise);
  await within(readEntered.promise);
  child.emitMessage({ event: 'intent', base: 0, payload: [1, 3] });
  await within(submitted.promise);
  releaseRead.resolve(head(1, state1));
  const op = await within(applyEntered.promise);
  expect(op.base).toBe(0);
  expect(op.action).toEqual({ kind: 'dig', slot: 3 });
  expect(child.messages.filter((m) => m.kind === 'snapshot').map((m) => m.revision)).toEqual([0]);
  expect(ops).toHaveLength(1);
  releaseApply.resolve();
  await within(frame1.promise);
  child.present(head(1, state1));
  await within(presented1.promise);
  child.emitMessage({ mode: 'native', stopReceipt: true });
  child.stop();
  expect(await within(result)).toBe(1);
  expect(ops).toHaveLength(1);
});

test('watch seat and wrong-base intent do not write', async () => {
  for (const role of ['watch', 'bank']) {
    const p0 = deferred(),
      p1 = deferred(),
      frame1 = deferred(),
      afterPresentationRead = deferred(),
      writes: Operation[] = [];
    let ready = false,
      releaseRead = deferred<Head>(),
      first = true;
    const service = {
      role,
      initial: head(0),
      read: async () => {
        if (first) {
          first = false;
          return releaseRead.promise;
        }
        if (ready) afterPresentationRead.resolve();
        return head(1, state1);
      },
      apply: async (op: Operation) => {
        writes.push(op);
        throw Error('unexpected apply');
      },
      lookup: async () => null,
    };
    const child = new Child((m) => {
        if (m.kind === 'snapshot' && m.revision === 1) frame1.resolve();
      }),
      abort = new AbortController();
    const result = start(child, service, abort, {
      presented: (e: any) => {
        if (e.revision === 0) p0.resolve();
        else {
          ready = true;
          p1.resolve();
        }
      },
    });
    await Promise.resolve();
    child.present(head(0));
    await within(p0.promise);
    child.emitMessage({ event: 'intent', base: role === 'watch' ? 0 : 99, payload: [1, 3] });
    releaseRead.resolve(head(1, state1));
    await within(frame1.promise);
    child.present(head(1, state1));
    // Presentation is parsed after the intent; a later read proves the sync loop continued.
    await within(p1.promise);
    await within(afterPresentationRead.promise);
    expect(writes).toEqual([]);
    child.emitMessage({ mode: 'native', stopReceipt: true });
    child.stop();
    expect(await within(result)).toBe(1);
  }
});

test('cancellation kills child stuck during startup within shutdown budget', async () => {
  const beganStartup = deferred();
  const child = new Child(() => beganStartup.resolve(), false),
    abort = new AbortController(),
    writes: Operation[] = [];
  const service = {
    role: 'bank',
    initial: head(0),
    read: async () => head(0),
    apply: async (op: Operation) => {
      writes.push(op);
      throw Error('unexpected apply');
    },
    lookup: async () => null,
  };
  const result = start(child, service, abort);
  const outcome = result.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  // Startup never acknowledges initial frame and never responds to stdin EOF.
  await within(beganStartup.promise);
  abort.abort();
  const began = performance.now();
  await within(child.ended.promise);
  const settled = await within(outcome, 5500);
  expect('error' in settled && settled.error.message).toBe('E_NATIVE_SHUTDOWN');
  expect(child.kills).toBe(1);
  expect(performance.now() - began).toBeLessThan(5500);
  expect(writes).toEqual([]);
}, 7000);

test('lost apply acknowledgement remains unknown and never retries the write', async () => {
  const presented = deferred(),
    attempted = deferred<Operation>(),
    release = deferred();
  const writes: Operation[] = [],
    lookups: string[] = [];
  const service = {
    role: 'bank',
    initial: head(0),
    read: async () => head(0),
    apply: async (op: Operation) => {
      writes.push(op);
      attempted.resolve(op);
      await release.promise;
      throw Error('connection lost after apply');
    },
    lookup: async (id: string) => {
      lookups.push(id);
      return null;
    },
  };
  const child = new Child(),
    abort = new AbortController();
  const result = start(child, service, abort, { presented: () => presented.resolve() });
  const outcome = result.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await Promise.resolve();
  child.present(head(0));
  await within(presented.promise);
  child.emitMessage({ event: 'intent', base: 0, payload: [1, 3] });
  const op = await within(attempted.promise);
  release.resolve();
  const settled = await within(outcome);
  expect('error' in settled && settled.error.message).toMatch(
    /^Outcome unknown for a{32}:bank:[0-9a-f]{32}:0:[0-9a-f]{64}\. Reconcile with this seat first\.$/,
  );
  expect(writes).toHaveLength(1);
  expect(lookups).toEqual([op.id]);
});

test('authoritative session and fence refusals never become ambiguous outcomes', async () => {
  for (const reason of ['E_FENCED', 'E_SESSION']) {
    const child = new Child(),
      presented = deferred();
    let lookups = 0;
    const service = {
      role: 'bank',
      initial: head(0),
      read: async () => head(0),
      apply: async () => {
        throw Error(reason);
      },
      lookup: async () => {
        lookups++;
        return null;
      },
    };
    const result = start(child, service, new AbortController(), { presented: () => presented.resolve() });
    await Promise.resolve();
    child.present(head(0));
    await within(presented.promise);
    child.emitMessage({ event: 'intent', base: 0, payload: [1, 3] });
    await expect(within(result)).rejects.toThrow(reason);
    expect(lookups).toBe(0);
  }
});

test('cancelling an in-flight apply preserves unknown outcome', async () => {
  const presented = deferred(),
    attempted = deferred<Operation>(),
    abort = new AbortController();
  const writes: Operation[] = [],
    lookups: string[] = [];
  const service = {
    role: 'bank',
    initial: head(0),
    read: async () => head(0),
    apply: async (op: Operation) => {
      writes.push(op);
      attempted.resolve(op);
      await new Promise<void>((_, reject) =>
        abort.signal.addEventListener('abort', () => reject(Error('aborted')), { once: true }),
      );
      throw Error('unreachable');
    },
    lookup: async (id: string) => {
      lookups.push(id);
      throw Error('aborted lookup');
    },
  };
  const child = new Child();
  const result = start(child, service, abort, { presented: () => presented.resolve() });
  const outcome = result.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await Promise.resolve();
  child.present(head(0));
  await within(presented.promise);
  child.emitMessage({ event: 'intent', base: 0, payload: [1, 3] });
  const op = await within(attempted.promise);
  abort.abort();
  const settled = await within(outcome);
  expect('error' in settled && settled.error.message).toMatch(
    /^Outcome unknown for a{32}:bank:[0-9a-f]{32}:0:[0-9a-f]{64}\. Reconcile with this seat first\.$/,
  );
  expect(writes).toHaveLength(1);
  expect(lookups).toEqual([op.id]);
});
