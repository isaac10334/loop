// Trusted host only. No guest imports, event grants or ambient input capture.
import { createGpuSession } from '@loop-kit/host-browser';
import code from './scene.wgsl' with { type: 'text' };
import { count, edit, samples, seed, simulation, stats, warmup } from './replay.mjs';

function check(ok, message) {
  if (!ok) throw Error(message);
}

// Resolve one pair per frame into a fixed staging area. Map once after the run,
// never stall the animation loop for an individual result.
function timestamps(session) {
  if (!session.enabledFeatures.includes('timestamp-query')) return null;
  const { device } = session;
  const querySet = session.trackQuerySet(device.createQuerySet({ type: 'timestamp', count: 2 }));
  const resolve = session.trackBuffer(device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }));
  const read = session.trackBuffer(device.createBuffer({ size: samples * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }));
  return {
    writes: { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
    record(encoder, index) {
      encoder.resolveQuerySet(querySet, 0, 2, resolve, 0);
      encoder.copyBufferToBuffer(resolve, 0, read, index * 16, 16);
    },
    async result() {
      await read.mapAsync(GPUMapMode.READ);
      session.assertActive();
      try {
        const raw = new BigUint64Array(read.getMappedRange());
        const durations = [];
        for (let i = 0; i < raw.length; i += 2) {
          check(raw[i + 1] >= raw[i], 'Reversed GPU timestamps');
          durations.push(Number(raw[i + 1] - raw[i]) / 1e6);
        }
        return { ms: stats(durations), zeroDeltas: durations.filter(n => n === 0).length };
      } finally { read.unmap(); }
    },
  };
}

async function renderer(session, canvas) {
  const { device } = session;
  const context = canvas.getContext('webgpu');
  const format = navigator.gpu.getPreferredCanvasFormat();
  session.configure(context, () => context.configure({ device, format }));
  const module = device.createShaderModule({ code });
  const pipeline = await device.createRenderPipelineAsync({
    layout: 'auto', vertex: { module, entryPoint: 'vs' },
    fragment: { module, entryPoint: 'fs', targets: [{ format }] },
  });
  session.assertActive();
  const clock = timestamps(session);
  const { data, step } = simulation();
  const buffer = session.trackBuffer(device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }));
  const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer } }] });
  return { clock, step, bytes: data.byteLength, draw(index) {
    session.assertActive();
    device.queue.writeBuffer(buffer, 0, data);
    const encoder = device.createCommandEncoder();
    const target = context.getCurrentTexture();
    check(target.width === canvas.width && target.height === canvas.height, 'Stale canvas size');
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store' }],
      timestampWrites: index === undefined ? undefined : clock?.writes,
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.draw(3, count + 1);
    pass.end();
    if (index !== undefined) clock?.record(encoder, index);
    device.queue.submit([encoder.finish()]);
  } };
}

async function measure(scene) {
  const frame = [], cpu = [], sim = [];
  let previous;
  for (let tick = 0; tick < warmup + samples; tick++) {
    const now = await new Promise(requestAnimationFrame);
    const start = performance.now();
    scene.step(tick);
    const encodedFrom = performance.now();
    scene.draw(tick < warmup ? undefined : tick - warmup);
    const submitted = performance.now();
    if (tick >= warmup) {
      frame.push(now - previous);
      sim.push(encodedFrom - start);
      cpu.push(submitted - encodedFrom);
    }
    previous = now;
  }
  const rafMs = stats(frame);
  check(rafMs.p50 > 0, 'Missing animation cadence');
  return {
    seed, count, edit, warmup, samples, rafMs, simulationMs: stats(sim), cpuSubmitMs: stats(cpu),
    estimatedMissedCallbacks: frame.reduce((n, dt) => n + Math.max(0, Math.round(dt / rafMs.p50) - 1), 0),
    displayedDrops: null, uploadBytesPerTick: scene.bytes, sampledUploadBytes: scene.bytes * samples,
    gpuPass: scene.clock ? await scene.clock.result() : null,
  };
}

// First real adapter request in this page. Include completion here only.
async function firstFrame(canvas, optionalFeatures, losses) {
  const start = performance.now();
  const session = await createGpuSession({ gpu: navigator.gpu, optionalFeatures,
    onLost: info => losses.push(info.reason) });
  const acquired = performance.now();
  const { device } = session;
  try {
    device.pushErrorScope('validation');
    const scene = await renderer(session, canvas);
    const ready = performance.now();
    scene.step(0);
    const simulated = performance.now();
    scene.draw();
    const submitted = performance.now();
    await device.queue.onSubmittedWorkDone();
    const completed = performance.now();
    const error = await device.popErrorScope();
    check(!error, error?.message);
    session.assertActive();
    // Destroy outside session.dispose() so the actual lost handler must close it.
    device.destroy();
    await device.lost;
    check(!session.active && losses.length === 1 && losses[0] === 'destroyed', 'Loss cleanup failed');
    const { vendor, architecture, isFallbackAdapter } = session.adapter.info;
    return { vendor, architecture, isFallbackAdapter, acquireMs: acquired - start,
      setupMs: ready - acquired, simulationMs: simulated - ready, cpuSubmitMs: submitted - simulated,
      drainMs: completed - submitted, totalMs: completed - start };
  } finally { session.dispose(); }
}

async function run() {
  await createGpuSession({ gpu: { requestAdapter: async () => null } }).then(session => {
    session.dispose();
    throw Error('Denied adapter accepted');
  }, error => check(error.message === 'No WebGPU adapter', String(error)));

  const canvas = document.body.appendChild(document.createElement('canvas'));
  canvas.width = 1920;
  canvas.height = 1080;
  const stop = new AbortController();
  const losses = [];
  const onLost = info => losses.push(info.reason);
  // Mask advertised features, but exercise drawing and resize on a real device.
  const gpu = { async requestAdapter() {
    const adapter = await navigator.gpu?.requestAdapter();
    return adapter && { requestDevice: descriptor => adapter.requestDevice(descriptor) };
  } };
  const optionalFeatures = ['timestamp-query'];
  const cold = await firstFrame(canvas, optionalFeatures, losses);
  canvas.width = 960;
  canvas.height = 540;
  const probe = await createGpuSession({ gpu, optionalFeatures, onLost, signal: stop.signal });
  const captures = {};
  try {
    probe.device.pushErrorScope('validation');
    const scene = await renderer(probe, canvas);
    check(!scene.clock && !probe.device.features.has('timestamp-query'), 'Unexpected timestamp feature');
    scene.draw(0);
    await probe.device.queue.onSubmittedWorkDone();
    probe.assertActive();
    canvas.width = 1920;
    canvas.height = 1080;
    for (let tick = 0; tick <= edit; tick++) {
      scene.step(tick);
      if (tick >= edit - 1) {
        scene.draw();
        // Check the orange rim at its expected new position, not just a
        // difference between frames (particles and camera also move).
        const pixel = document.createElement('canvas').getContext('2d');
        const [x, y] = tick === edit ? [949, 719] : [707, 490];
        pixel.drawImage(canvas, x, y, 1, 1, 0, 0, 1, 1);
        const [r, g, b] = pixel.getImageData(0, 0, 1, 1).data;
        check(r > 240 && g > 120 && g < 160 && b < 80, `Missing rim at tick ${tick}`);
        captures[tick === edit ? 'after' : 'before'] = canvas.toDataURL();
      }
    }
    check(captures.before !== captures.after, 'Unchanged captures');
    const error = await probe.device.popErrorScope();
    check(!error, error?.message);
    probe.assertActive();
    stop.abort();
    check(!probe.active && (await probe.device.lost).reason === 'destroyed', 'Abort failed');
  } finally { probe.dispose(); }

  const session = await createGpuSession({ gpu: navigator.gpu, optionalFeatures, onLost });
  const { device, adapter } = session;
  try {
    device.pushErrorScope('validation');
    const scene = await renderer(session, canvas);
    const metrics = await measure(scene);
    await device.queue.onSubmittedWorkDone();
    const error = await device.popErrorScope();
    check(!error, error?.message);
    session.assertActive();
    const { vendor, architecture, isFallbackAdapter } = adapter.info;
    session.dispose();
    check(!session.active && (await device.lost).reason === 'destroyed', 'Disposal failed');
    return { captures, result: { vendor, architecture, isFallbackAdapter, width: canvas.width, height: canvas.height,
      cold, ...metrics, losses, recoveredAfterDestroy: true, abortAndReopen: true, disposed: true } };
  } finally { session.dispose(); }
}

run().then(receipt => { globalThis.gpuSmokeReceipt = receipt; }, error => {
  globalThis.gpuSmokeReceipt = { error: String(error) };
});
