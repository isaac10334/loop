import { expect, test } from 'bun:test';
import type { Lease } from './contract';
import { dispatch, type Boundary, type WorkerOptions } from './dispatch';

const env = {
  LOOP_COMPILER_URL: 'http://127.0.0.1:3210', LOOP_COMPILER_WORKER: 'alpha', LOOP_COMPILER_TOKEN: 'test-only',
  LOOP_WAT_WASMTIME: 'D:/tools/w.exe', LOOP_WAT_DRIVER: 'D:/tools/d.wasm', LOOP_WAT_PARSER: 'D:/tools/p.wasm',
  EXTRA_SECRET: 'not-authorized', LOOP_COMPILER_AFTER_UPLOAD: 'must-not-run',
};
const pins = { wasmtime: '1'.repeat(64), driver: '2'.repeat(64), parser: '3'.repeat(64) };
const ref = { id: 'job', generation: 2, proof: 'attempt-secret' };
const source = '(component ;; é\n)';
const lease: Lease = { ...ref, source, source_sha256: Bun.SHA256.hash(source, 'hex'), renew_ms: 1750, pins };
const bytes = Uint8Array.of(0, 97, 115, 109, 13, 0, 1, 0);
const digest = Bun.SHA256.hash(bytes, 'hex');
const status = (status = 204) => new Response(null, { status });
const gate = () => Promise.withResolvers<void>();

// No service, process, production tools or real-time sleeps. Drain after the last claim.
function setup(...claims: (Lease | Response)[]) {
  const controller = new AbortController();
  const calls: { url: string; init: BunFetchRequestInit; body: unknown; step: string }[] = [];
  const compiled: unknown[][] = [];
  const timers: { ms: number; fire: () => void }[] = [];
  const replies: Record<string, () => Promise<Response>> = {};
  let busy = 0, peak = 0;
  const io: Boundary = {
    pins: async () => pins,
    compile: async (...args) => { compiled.push(args); return { bytes }; },
    async request(url, init) {
      const step = url.split('/').at(-1)!;
      calls.push({ url, init, step, body: JSON.parse(String(init.body)) });
      peak = Math.max(peak, ++busy);
      try {
        if (step !== 'claim') return replies[step] ? await replies[step]() : status();
        const item = claims.shift();
        if (!item) { controller.abort(); return status(); }
        return item instanceof Response ? item : Response.json(item);
      } finally { busy--; }
    },
    async wait(ms, signal) {
      if (ms < 1500 || signal.aborted) return;
      const tick = gate();
      timers.push({ ms, fire: tick.resolve });
      signal.addEventListener('abort', () => tick.resolve(), { once: true });
      await tick.promise;
    },
  };
  const run = (options: WorkerOptions = {}) => dispatch({ env, signal: controller.signal, ...options }, io);
  return { io, calls, timers, compiled, replies, run, controller, peak: () => peak, steps: () => calls.map(c => c.step) };
}

test('idle then exact claim, flattened upload, commit; only tool paths and source reach compiler', async () => {
  const f = setup(status(), lease);
  await f.run();
  expect(f.steps()).toEqual(['claim', 'claim', 'upload', 'commit', 'claim']);
  const worker = 'alpha';
  expect(f.calls.map(c => c.body)).toEqual([
    { worker, pins }, { worker, pins },
    { worker, ...ref, digest, bytes_base64: 'AGFzbQ0AAQA=' }, { worker, ...ref, digest }, { worker, pins },
  ]);
  for (const { url, init, step } of f.calls) {
    expect(url).toBe(`${env.LOOP_COMPILER_URL}/api/v1/compiler/${step}`);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit', proxy: '', verbose: false, decompress: false });
    expect(init.headers).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer test-only' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  }
  expect(f.compiled).toEqual([[source, { wasmtime: 'D:/tools/w.exe', driver: 'D:/tools/d.wasm', parser: 'D:/tools/p.wasm' }, expect.any(AbortSignal)]]);
});

test('only an exact loopback origin and a single bearer token are accepted', async () => {
  const f = setup();
  for (const url of ['http://localhost:3210', 'https://127.0.0.1:1', `${env.LOOP_COMPILER_URL}/`, 'http://127.0.0.1:65536',
    'http://127.0.0.1:0', 'http://127.1:1', 'http://u:p@127.0.0.1:1', `${env.LOOP_COMPILER_URL}@example.org`]) {
    await expect(f.run({ env: { ...env, LOOP_COMPILER_URL: url } })).rejects.toThrow('configuration');
  }
  await expect(f.run({ env: { ...env, LOOP_COMPILER_TOKEN: 'abc\r\nCookie: x' } })).rejects.toThrow('configuration');
  expect(f.steps()).toEqual([]);
});

test('bad hash, pins, lease or oversized body never compile or settle', async () => {
  const oversized = new Response(' '.repeat(410000) + JSON.stringify(lease));
  const huge = 'é'.repeat(32769);
  const f = setup({ ...lease, source: 'changed' }, { ...lease, pins: { ...pins, driver: 'changed' } },
    { ...lease, renew_ms: 1 }, { ...lease, generation: 1.5 }, { ...lease, proof: '' }, oversized,
    { ...lease, source: huge, source_sha256: Bun.SHA256.hash(huge, 'hex') });
  await f.run();
  expect(f.compiled).toEqual([]);
  expect(f.steps()).toEqual(Array(8).fill('claim'));
});

test('renewal loss aborts compiler, joins cleanup before another claim, drops late output', async () => {
  const f = setup(lease, { ...lease, generation: 3 });
  const started = gate(), lost = gate(), drained = gate();
  f.replies.renew = async () => status(409);
  let count = 0;
  f.io.compile = async (_, __, signal) => {
    if (++count === 1) {
      signal.addEventListener('abort', () => lost.resolve());
      started.resolve();
      await drained.promise;
    }
    return { bytes };
  };
  const done = f.run();
  await started.promise;
  expect(f.timers[0].ms).toBe(1750);
  f.timers[0].fire();
  await lost.promise;
  expect(f.steps()).toEqual(['claim', 'renew']);
  expect(f.calls[1].body).toEqual({ worker: 'alpha', ...ref });
  drained.resolve();
  await done;
  expect(f.steps()).toEqual(['claim', 'renew', 'claim', 'upload', 'commit', 'claim']);
  expect(f.calls[4].body).toEqual({ worker: 'alpha', ...ref, generation: 3, digest });
});

test('renewal queued during upload precedes commit, with only one request in flight', async () => {
  const f = setup(lease);
  const uploading = gate(), finishUpload = gate(), renewing = gate(), finishRenew = gate();
  f.replies.upload = async () => { uploading.resolve(); await finishUpload.promise; return status(); };
  f.replies.renew = async () => { renewing.resolve(); await finishRenew.promise; return status(); };
  const done = f.run();
  await uploading.promise;
  f.timers[0].fire();
  finishUpload.resolve();
  await renewing.promise;
  expect(f.steps()).toEqual(['claim', 'upload', 'renew']);
  finishRenew.resolve();
  await done;
  expect(f.peak()).toBe(1);
  expect(f.steps()).toEqual(['claim', 'upload', 'renew', 'commit', 'claim']);
});

test('post-upload harness receives no source or token, stays renewable, and cannot commit after lease loss', async () => {
  const f = setup(lease);
  const parked = gate();
  f.replies.renew = async () => status(409);
  let args: unknown[] = [];
  const done = f.run({ afterUpload: async (...hook) => { args = hook; parked.resolve(); await gate().promise; } });
  await parked.promise;
  expect(args).toEqual([ref, digest, expect.any(AbortSignal)]);
  expect(f.steps()).toEqual(['claim', 'upload']);
  f.timers[0].fire();
  await done;
  expect((args[2] as AbortSignal).aborted).toBe(true);
  expect(f.steps()).toEqual(['claim', 'upload', 'renew', 'claim']);
});

test('stale upload skips hook; ambiguous commit never fails or retries; next job can proceed', async () => {
  const f = setup(lease, lease, lease);
  let uploads = 0, commits = 0, hooks = 0;
  f.replies.upload = async () => status(++uploads === 1 ? 409 : 204);
  f.replies.commit = async () => { if (++commits === 1) throw new DOMException('timeout', 'TimeoutError'); return status(); };
  await f.run({ afterUpload: async ref => { hooks++; ref.proof = 'changed'; } });
  expect(hooks).toBe(2);
  expect(f.steps()).toEqual(['claim', 'upload', 'claim', 'upload', 'commit', 'claim', 'upload', 'commit', 'claim']);
  expect(f.calls[4].body).toEqual({ worker: 'alpha', ...ref, digest });
});

test('only safe diagnostics cross the boundary; timeout abandons and cleanup failure stops', async () => {
  const f = setup(lease, lease, lease);
  let n = 0;
  f.io.compile = async () => ++n === 1 ? { code: 'malformed', line: 1, column: 2, extra: 'private' }
    : n === 2 ? { code: 'timeout' } : { code: 'dependency' };
  await expect(f.run()).rejects.toThrow('dependency');
  expect(f.steps()).toEqual(['claim', 'fail', 'claim', 'claim']);
  expect(f.calls[1].body).toEqual({ worker: 'alpha', ...ref, error: { code: 'malformed', line: 1, column: 2 } });
});

test('explicit shutdown drains during startup or an in-flight compile without reporting failure', async () => {
  const startup = setup(lease);
  startup.io.pins = async () => { startup.controller.abort(); throw Error('dependency'); };
  await startup.run();
  expect(startup.calls).toHaveLength(0);
  const f = setup(lease);
  f.io.compile = async (_, __, signal) => {
    f.controller.abort();
    expect(signal.aborted).toBe(true);
    return { code: 'malformed' };
  };
  await f.run();
  expect(f.steps()).toEqual(['claim']);
});

test('auth denial stops polling, including during renewal', async () => {
  const denied = setup(status(401));
  await expect(denied.run()).rejects.toThrow('authorization');
  expect(denied.steps()).toEqual(['claim']);
  const f = setup(lease);
  f.replies.renew = async () => status(403);
  f.io.compile = async (_, __, signal) => {
    f.timers[0].fire();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve()));
    return { code: 'cancelled' };
  };
  await expect(f.run()).rejects.toThrow('authorization');
  expect(f.steps()).toEqual(['claim', 'renew']);
});
