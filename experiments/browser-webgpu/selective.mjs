// Two independent trusted sessions. Only the selective renderer can reuse scene data or light.
import { createGpuSession } from '@loop-kit/host-browser';
import code from './selective.wgsl' with { type: 'text' };
import { count, edit, seed, simulation } from './replay.mjs';
import { dirtyRanges } from './ranges.mjs';

function check(ok, message) {
  if (!ok) throw Error(message);
}

const budget = (1920 + 240) * (1080 + 120) * 4;
const sceneBytes = (count + 1) * 16;

async function renderer(full) {
  const start = performance.now();
  let light;
  const totals = { buffers: 0, modules: 0, pipelines: 0, staticWrites: 0, maps: 0,
    evictions: 0, liveBytes: 0, peakBytes: 0, draws: 0, refreshes: 0 };
  function release() {
    light?.destroy();
    light = undefined;
    totals.liveBytes = 0;
  }
  const session = await createGpuSession({ gpu: navigator.gpu, onLost: release });
  const { device } = session;
  const canvas = document.createElement('canvas');
  function close() {
    release();
    session.dispose();
    canvas.remove();
  }
  try {
    document.body.append(canvas);
    const context = canvas.getContext('webgpu');
    const format = navigator.gpu.getPreferredCanvasFormat();
    session.configure(context, () => context.configure({ device, format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC }));
    const module = device.createShaderModule({ code });
    totals.modules++;
    async function pipeline(suffix, target) {
      totals.pipelines++;
      return device.createRenderPipelineAsync({
        layout: 'auto', vertex: { module, entryPoint: 'vs' + suffix },
        fragment: { module, entryPoint: 'fs' + suffix, targets: [{ format: target }] },
      });
    }
    const illuminate = await pipeline('Light', 'r32float');
    const present = await pipeline('', format);
    session.assertActive();
    function buffer(size, usage) {
      totals.buffers++;
      return session.trackBuffer(device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST }));
    }
    const scene = buffer(sceneBytes, GPUBufferUsage.STORAGE);
    const viewport = buffer(16, GPUBufferUsage.UNIFORM);
    const lamp = buffer(16, GPUBufferUsage.UNIFORM);
    const read = buffer(1920 * 1080 * 4, GPUBufferUsage.MAP_READ);
    device.queue.writeBuffer(lamp, 0, new Float32Array([530, 360]));
    totals.staticWrites++;
    const common = [{ binding: 0, resource: { buffer: scene } }, { binding: 3, resource: { buffer: lamp } }];
    const inputs = device.createBindGroup({ layout: illuminate.getBindGroupLayout(0), entries: common });
    let previous, bindings, age = 0;
    const setupMs = performance.now() - start;

    async function frame(data, width, height) {
      session.assertActive();
      await new Promise(requestAnimationFrame);
      session.assertActive();
      const begin = performance.now();
      const resized = canvas.width !== width || canvas.height !== height;
      const refresh = full || !light || resized || data[2] !== previous[2] || data[3] !== previous[3];
      const ranges = full || !previous ? [[0, sceneBytes]] : dirtyRanges(previous, data);
      for (const [offset, bytes] of ranges) {
        device.queue.writeBuffer(scene, offset, data.buffer, data.byteOffset + offset, bytes);
      }
      if (resized || full) {
        if (resized) {
          canvas.width = width;
          canvas.height = height;
        }
        device.queue.writeBuffer(viewport, 0, new Float32Array([width, height]));
      }
      const bytes = (width + 240) * (height + 120) * 4;
      check(bytes <= budget, 'Oversize light map');
      // Each prior frame completed through readback. Retire before allocating its replacement.
      if (full) release();
      if (light && resized && totals.liveBytes + bytes > budget) {
        totals.evictions++;
        release();
      }
      check(!light || !resized, 'Fixture must force eviction on resize');
      if (!light) {
        light = device.createTexture({ size: [width + 240, height + 120], format: 'r32float',
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
        totals.maps++;
        totals.liveBytes += bytes;
        totals.peakBytes = Math.max(totals.peakBytes, totals.liveBytes);
        bindings = device.createBindGroup({ layout: present.getBindGroupLayout(0), entries: [
          ...common, { binding: 1, resource: light.createView() }, { binding: 2, resource: { buffer: viewport } },
        ] });
      }
      const encoder = device.createCommandEncoder();
      function draw(texture, pipeline, group, instances) {
        const pass = encoder.beginRenderPass({ colorAttachments: [
          { view: texture.createView(), loadOp: 'clear', storeOp: 'store' },
        ] });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.draw(3, instances);
        pass.end();
      }
      if (refresh) {
        draw(light, illuminate, inputs, 1);
        totals.refreshes++;
        age = 0;
      } else age++;
      const target = context.getCurrentTexture();
      check(target.width === width && target.height === height, 'Stale target');
      draw(target, present, bindings, count + 1);
      totals.draws++;
      const size = width * height * 4;
      encoder.copyTextureToBuffer({ texture: target }, { buffer: read, bytesPerRow: width * 4 }, [width, height]);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ, 0, size);
      try {
        session.assertActive();
        const ms = performance.now() - begin;
        previous ??= new Float32Array(data.length);
        previous.set(data);
        return { pixels: new Uint32Array(read.getMappedRange(0, size)).slice(), ranges, age, ms };
      } finally { read.unmap(); }
    }
    return { session, totals, frame, setupMs, close };
  } catch (error) {
    close();
    throw error;
  }
}

async function compare() {
  const frames = [], devices = [];
  const moving = simulation();
  for (let tick = 0; tick < edit; tick++) moving.step(tick);
  const data = moving.data.slice();
  moving.step(edit);
  const reference = await renderer(true);
  let cached, last;
  async function open() {
    cached = await renderer(false);
    devices.push({ setupMs: cached.setupMs, totals: cached.totals });
  }
  async function sample(name, age, expected, width = 1920, height = 1080) {
    const a = await cached.frame(data, width, height);
    const b = await reference.frame(data, width, height);
    check(a.age === age && b.age === 0, name + ' light age');
    check(JSON.stringify(a.ranges) === JSON.stringify(expected), name + ' dirty ranges');
    check(a.pixels.length === b.pixels.length && a.pixels.some(p => p !== a.pixels[0]), name + ' empty frame');
    let changed = 0;
    for (let i = 0; i < a.pixels.length; i++) {
      if (a.pixels[i] !== b.pixels[i]) throw Error(name + ' pixel ' + i);
      if (last && last.length === a.pixels.length && last[i] !== a.pixels[i]) changed++;
    }
    if (last?.length === a.pixels.length) {
      const stable = ['unchanged', 'recovery', 'reused'].includes(name);
      check(stable === (changed === 0), name + ' unexpected image delta');
    }
    last = a.pixels;
    frames.push({ name, width, height, age, ranges: a.ranges, ms: a.ms, fullMs: b.ms });
  }
  const all = [[0, sceneBytes]];
  try {
    await open();
    await sample('cold', 0, all);
    await sample('unchanged', 1, []);
    data[0] -= 1;
    await sample('camera', 2, [[0, 4]]);
    data.set([530, 460], 4);
    data.set([650, 460], 400);
    await sample('particles', 3, [[16, 8], [1600, 8]]);
    // Isolate the recorded obstacle edit from the rest of the moving tick.
    data.set(moving.data.subarray(2, 4), 2);
    await sample('obstacle', 0, [[8, 8]]);
    data.set(moving.data);
    await sample('motion', 1, all);
    await sample('resize', 0, [], 1280, 720);
    await sample('return', 0, []);
    const first = cached.totals;
    check(first.evictions === 2 && first.maps === 3 && first.draws === 8 && first.refreshes === 4, 'Cache lifetime');
    const { device } = cached.session;
    device.destroy();
    check((await device.lost).reason === 'destroyed' && !cached.session.active && !first.liveBytes, 'Loss cleanup');
    let denied = false;
    try { await cached.frame(data, 1920, 1080); } catch { denied = true; }
    check(denied && first.draws === 8, 'Lost device accepted work');
    cached.close();
    await open();
    await sample('recovery', 0, all);
    await sample('reused', 1, []);
    check(cached.totals.maps === 1 && cached.totals.draws === 2 && cached.totals.refreshes === 1, 'Recovery reuse');
    check(reference.totals.maps === frames.length && reference.totals.refreshes === frames.length &&
      reference.totals.draws === frames.length, 'Incomplete reference');
    for (const { totals } of devices) {
      check(totals.peakBytes === budget && totals.buffers === 4 && totals.modules === 1 &&
        totals.pipelines === 2 && totals.staticWrites === 1, 'Resource bounds');
    }
    const { vendor, architecture, isFallbackAdapter } = cached.session.adapter.info;
    return { seed, edit, vendor, architecture, isFallbackAdapter, budget, devices,
      full: { setupMs: reference.setupMs, totals: reference.totals }, frames };
  } finally {
    cached?.close();
    reference.close();
    check(!cached?.totals.liveBytes && !reference.totals.liveBytes, 'Leaked map');
  }
}

compare().then(result => { globalThis.gpuSmokeReceipt = { result }; }, error => {
  globalThis.gpuSmokeReceipt = { error: String(error) };
});
