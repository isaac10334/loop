import { describe, expect, expectTypeOf, test } from 'bun:test';
import { createGpuSession, type GpuAdapterResource } from '../src/index.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => resolve = r);
  return { promise, resolve };
}

function fixture() {
  const lost = deferred<{ message: string }>();
  const counts = { device: 0, canvas: 0, buffer: 0, texture: 0, querySet: 0 };
  const device = { lost: lost.promise, destroy() { counts.device++; }, label: 'test device' };
  const adapter = { requestDevice: async () => device }; // Legacy, descriptor-free adapter.
  const gpu = { requestAdapter: async () => adapter };
  const context = { unconfigure() { counts.canvas++; } };
  const resource = <K extends 'buffer' | 'texture' | 'querySet'>(kind: K) => ({ kind, destroy() { counts[kind]++; } });
  return { gpu, device, adapter, lost, context, resource, counts };
}

const cleaned = { device: 1, canvas: 1, buffer: 1, texture: 1, querySet: 1 };

describe('injected GPU session', () => {
  test('missing GPU and missing adapter fail', async () => {
    await expect(createGpuSession({})).rejects.toThrow('WebGPU unavailable');
    await expect(createGpuSession({gpu: {requestAdapter: async () => null}})).rejects.toThrow('No WebGPU adapter');
  });

  test.each([
    { name: 'supported', advertised: ['timestamp-query'], requested: ['timestamp-query', 'unknown', 'timestamp-query'], enabled: ['timestamp-query'] },
    { name: 'unsupported', advertised: [], requested: ['timestamp-query'], enabled: [] },
    { name: 'legacy', advertised: undefined, requested: ['timestamp-query'], enabled: [] },
    { name: 'not requested', advertised: ['timestamp-query'], requested: undefined, enabled: [] },
  ])('negotiates optional features: $name', async ({advertised, requested, enabled}) => {
    const f = fixture();
    // Test compatibility with an adapter exposing a narrower, native-style descriptor.
    type Descriptor = { requiredFeatures?: Iterable<'timestamp-query'>; label?: string };
    const calls: [Descriptor?][] = [];
    const adapter = {
      ...(advertised && {features: new Set(advertised)}),
      requestDevice: async (...args: [Descriptor?]) => {
        calls.push(args);
        return f.device;
      },
    } satisfies GpuAdapterResource<typeof f.device>;
    const session = await createGpuSession({gpu: {requestAdapter: async () => adapter}, ...(requested && {optionalFeatures: requested})});
    try {
      expect(calls).toEqual(enabled.length ? [[{requiredFeatures: enabled}]] : [[]]);
      expect(session.enabledFeatures).toEqual(enabled);
      expect(Object.isFrozen(session.enabledFeatures)).toBe(true);
      expectTypeOf(session.adapter).toEqualTypeOf<typeof adapter>();
      expectTypeOf(session.device).toEqualTypeOf<typeof f.device>();
    } finally { session.dispose(); }
  });

  test('device acquisition failure is not retried with fewer features', async () => {
    let requests = 0;
    const adapter = {
      features: new Set(['timestamp-query']),
      requestDevice: async () => { requests++; throw Error('device'); },
    };
    await expect(createGpuSession({gpu: {requestAdapter: async () => adapter}, optionalFeatures: ['timestamp-query']})).rejects.toThrow('device');
    expect(requests).toBe(1);
  });

  test('abort while adapter pending skips device acquisition', async () => {
    const f = fixture(), pending = deferred<typeof f.adapter>(), abort = new AbortController();
    let requests = 0;
    const start = createGpuSession({gpu: {requestAdapter: () => pending.promise}, signal: abort.signal});
    abort.abort();
    await expect(start).rejects.toBe(abort.signal.reason);
    pending.resolve({requestDevice: async () => { requests++; return f.device; }});
    await Promise.resolve();
    expect(requests).toBe(0);
  });

  test('partial initialization unwinds and siblings remain independent', async () => {
    const a = fixture(), b = fixture();
    const one = await createGpuSession({gpu: a.gpu}), two = await createGpuSession<typeof b.device, typeof b.adapter>({gpu: b.gpu});
    one.trackBuffer(a.resource('buffer'));
    one.trackTexture(a.resource('texture'));
    one.trackQuerySet(a.resource('querySet'));
    expect(() => one.configure(a.context, () => { throw Error('configure'); })).toThrow('configure');
    one.dispose();
    expect(a.counts).toEqual(cleaned);
    expect(two.active).toBe(true);
    expect(b.counts.device).toBe(0);
    two.dispose();
  });

  test('abort while device pending rejects and destroys late device', async () => {
    const f = fixture(), pending = deferred<typeof f.device>(), entered = deferred<void>(), abort = new AbortController();
    const start = createGpuSession({gpu: {requestAdapter: async () => ({requestDevice: () => {
      entered.resolve();
      return pending.promise;
    }})}, signal: abort.signal});
    await entered.promise;
    abort.abort();
    await expect(start).rejects.toBe(abort.signal.reason);
    pending.resolve(f.device);
    await Promise.resolve();
    expect(f.counts.device).toBe(1);
  });

  test.each(['dispose', 'abort', 'loss'] as const)('%s destroys all owned resources exactly once', async exit => {
    const f = fixture(), abort = new AbortController();
    const notices: { readonly message?: string }[] = [];
    const session = await createGpuSession({gpu: f.gpu, signal: abort.signal, onLost: info => notices.push(info)});
    const b = f.resource('buffer'), t = f.resource('texture'), q = f.resource('querySet');
    expect(session.trackBuffer(b)).toBe(b);
    expectTypeOf(session.trackTexture(t)).toEqualTypeOf<typeof t>();
    expect(session.trackTexture(t)).toBe(t);
    expect(session.trackQuerySet(q)).toBe(q);
    session.trackBuffer(b);
    session.trackTexture(t);
    session.trackQuerySet(q);
    session.trackQuerySet(b); // One identity even across structurally compatible tracking methods.
    session.configure(f.context, () => {});
    const info = {message: 'lost'};
    if (exit === 'dispose') session.dispose();
    if (exit === 'abort') abort.abort();
    f.lost.resolve(info);
    await Promise.resolve();
    expect(session.active).toBe(false);
    expect(notices).toEqual(exit === 'loss' ? [info] : []);
    expect(() => session.trackBuffer(b)).toThrow();
    expect(() => session.trackTexture(t)).toThrow();
    expect(() => session.trackQuerySet(q)).toThrow();
    session.dispose();
    abort.abort();
    expect(f.counts).toEqual(cleaned);

    const late = fixture();
    const newBuffer = late.resource('buffer'), newTexture = late.resource('texture'), newQuerySet = late.resource('querySet');
    for (let i = 0; i < 2; i++) {
      expect(() => session.trackBuffer(newBuffer)).toThrow();
      expect(() => session.trackTexture(newTexture)).toThrow();
      expect(() => session.trackQuerySet(newQuerySet)).toThrow();
    }
    expect(late.counts).toEqual({...cleaned, device: 0, canvas: 0});
  });

  test('cleanup attempts every resource on error and never retries failed destruction', async () => {
    const f = fixture(), session = await createGpuSession({gpu: f.gpu});
    let attempts = 0;
    const broken = {destroy() { attempts++; throw Error('texture'); }};
    session.trackTexture(broken);
    session.trackBuffer(f.resource('buffer'));
    session.trackTexture(f.resource('texture'));
    session.trackQuerySet(f.resource('querySet'));
    session.configure(f.context, () => {});
    expect(() => session.dispose()).toThrow('WebGPU cleanup failed');
    expect(f.counts).toEqual(cleaned);
    expect(() => session.trackTexture(broken)).toThrow();
    session.dispose();
    expect(attempts).toBe(1);
  });
});
