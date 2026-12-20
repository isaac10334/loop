import { describe, expect, test } from 'bun:test';
import { MaterialCache } from './material-cache';
const m = (mode: 'natural' | 'survey' | 'clay') => ({ version: 1 as const, mode });
function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

describe('material cache', () => {
  test('warm reuse, bounded eviction and invalidation preserve current', async () => {
    let builds = 0;
    const c = new MaterialCache(
      'N',
      async (x) => {
        builds++;
        return x;
      },
      2,
    );
    await c.select(m('survey'));
    await c.select(m('natural'));
    await c.select(m('survey'));
    expect(builds).toBe(1);
    expect(c.stats().hits).toBe(2);
    await c.select(m('clay'));
    expect(c.stats().evictions).toBe(1);
    expect(c.stats().entries).toBe(2);
    c.invalidate();
    expect(c.current).toBe('clay');
    expect(c.stats().entries).toBe(1);
    await c.select(m('survey'));
    expect(builds).toBe(3);
  });
  test('out of order, explicit cancel, abort, invalidate and close cannot publish', async () => {
    const jobs: ReturnType<typeof deferred<string>>[] = [];
    const c = new MaterialCache('N', () => {
      const d = deferred<string>();
      jobs.push(d);
      return d.promise;
    });
    const a = c.select(m('survey')),
      b = c.select(m('clay'));
    jobs[1].resolve('C');
    expect(await b).toBe('published');
    jobs[0].resolve('S');
    expect(await a).toBe('stale');
    expect(c.current).toBe('C');
    const p = c.select(m('survey'));
    c.cancel();
    jobs[2].resolve('S');
    expect(await p).toBe('stale');
    const ac = new AbortController();
    const q = c.select(m('survey'), ac.signal);
    ac.abort();
    jobs[3].resolve('S');
    expect(await q).toBe('stale');
    const r = c.select(m('survey'));
    c.invalidate();
    jobs[4].resolve('S');
    expect(await r).toBe('stale');
    const s = c.select(m('survey'));
    c.close();
    jobs[5].resolve('S');
    expect(await s).toBe('stale');
    expect(c.current).toBe('C');
    expect(c.stats().entries).toBe(0);
    await expect(c.select(m('natural'))).rejects.toThrow('closed');
  });
  test('failures and malformed records retain last good', async () => {
    const c = new MaterialCache('N', async () => {
      throw Error('compile');
    });
    await expect(c.select(m('clay'))).rejects.toThrow('compile');
    expect(c.current).toBe('N');
    expect(c.stats().failures).toBe(1);
    await expect(c.select({ version: 1, mode: 'clay', code: 'guest' } as any)).rejects.toThrow('Invalid');
  });
});

// Inject a test platform into the real SDK session. No browser is claimed.
test('renderer mesh swap uses reviewed specialization, last-good, and leaves sky/compute untouched', async () => {
  const loss = deferred<{ message?: string }>();
  const descriptors: any[] = [];
  const used: any[] = [];
  let badBinding = false,
    holdPipeline = false;
  const held = deferred<any>();
  const pass = {
    setPipeline: (p: any) => used.push(p),
    setBindGroup() {},
    setVertexBuffer() {},
    setIndexBuffer() {},
    draw() {},
    drawIndexed() {},
    dispatchWorkgroups() {},
    end() {},
  };
  const device: any = {
    destroy() {},
    lost: loss.promise,
    limits: {
      maxBufferSize: 1e9,
      maxStorageBufferBindingSize: 1e9,
      maxStorageBuffersPerShaderStage: 8,
      maxComputeInvocationsPerWorkgroup: 256,
      maxComputeWorkgroupSizeX: 256,
      maxComputeWorkgroupsPerDimension: 65535,
      maxTextureDimension2D: 4096,
    },
    queue: { writeBuffer() {}, submit() {} },
    createBuffer: () => ({ destroy() {} }),
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
    createShaderModule: (d: any) => d,
    createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
    createRenderPipelineAsync: async (d: any) => {
      descriptors.push(d);
      if (d.fragment.module.bad) throw Error('invalid WGSL');
      if (holdPipeline) return held.promise;
      return { id: descriptors.length, getBindGroupLayout: () => ({}) };
    },
    pushErrorScope() {},
    popErrorScope: async () => (badBinding ? { message: 'bad layout' } : null),
    createBindGroup: (d: unknown) => d,
    createCommandEncoder: () => ({
      beginComputePass: () => pass,
      beginRenderPass: () => pass,
      finish: () => ({}),
    }),
  };
  const platform = {
    requestAdapter: async () => ({ requestDevice: async () => device }),
    getPreferredCanvasFormat: () => 'bgra8unorm',
  };
  const canvas: any = {
    width: 0,
    height: 0,
    getBoundingClientRect: () => ({ width: 100, height: 100 }),
    getContext: () => ({
      configure() {},
      unconfigure() {},
      getCurrentTexture: () => ({ createView: () => ({}) }),
    }),
  };
  const { createFieldRenderer } = await import('./field-renderer');
  const r = await createFieldRenderer(canvas, 'trusted kernel', {
    platform,
    moduleFactory: (_d, mode, reviewed) => (mode === 'clay' ? { bad: true } : reviewed),
  });
  const camera: any = { eye: [0, 1, 0], target: [0, 0, 1], fovY: 1 };
  r.draw([], camera);
  const natural = used.at(-1);
  await r.setMaterial(m('survey'));
  r.draw([], camera);
  expect(used.at(-1)).not.toBe(natural);
  await expect(r.setMaterial(m('clay'))).rejects.toThrow('invalid WGSL');
  r.draw([], camera);
  expect(r.materialStats().active).toBe('survey');
  await r.setMaterial(m('natural'));
  r.draw([], camera);
  expect(used.at(-1)).toBe(natural);
  expect(r.materialStats()).toMatchObject({
    sceneModules: 1,
    computePipelines: 1,
    skyPipelines: 1,
    meshPipelines: 3,
    hits: 1,
    failures: 1,
  });
  expect(descriptors[2].fragment.constants.material_mode).toBe(1);
  expect(descriptors[0].fragment.entryPoint).toBe('sky_fs');
  r.invalidateMaterials();
  badBinding = true;
  await expect(r.setMaterial(m('survey'))).rejects.toThrow('bad layout');
  expect(r.materialStats().active).toBe('natural');
  badBinding = false;
  holdPipeline = true;
  const pending = r.setMaterial(m('survey'));
  loss.resolve({ message: 'lost' });
  await r.lost;
  await Promise.resolve();
  held.resolve({ getBindGroupLayout: () => ({}) });
  expect(await pending).toBe('stale');
  expect(r.materialStats().closed).toBe(true);
  expect(r.materialStats().active).toBe('natural');
  r.close();
});
