// Trusted browser smoke, not a guest API or a GPU benchmark.
import { createGpuSession } from '@loop-kit/host-browser';

function check(condition, message) {
  if (!condition) throw Error(message);
}

async function exercise(optionalFeatures, signal) {
  const session = await createGpuSession({ gpu: navigator.gpu, optionalFeatures, signal: signal?.signal });
  const { adapter, device } = session;
  try {
    const feature = 'timestamp-query';
    const supported = adapter.features.has(feature);
    const expected = supported && optionalFeatures.includes(feature);
    const negotiated = session.enabledFeatures.includes(feature);
    check(negotiated === expected && device.features.has(feature) === expected, 'Timestamp feature negotiation mismatch');

    device.pushErrorScope('validation');
    const source = session.trackBuffer(device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }));
    const readback = session.trackBuffer(device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }));
    session.trackTexture(device.createTexture({ size: [1, 1], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT }));
    if (negotiated) session.trackQuerySet(device.createQuerySet({ type: 'timestamp', count: 2 }));
    const value = 0x4c4f4f50;
    device.queue.writeBuffer(source, 0, new Uint32Array([value]));
    const commands = device.createCommandEncoder();
    commands.copyBufferToBuffer(source, 0, readback, 0, 4);
    device.queue.submit([commands.finish()]);
    const validation = await device.popErrorScope();
    check(!validation, validation?.message);
    await readback.mapAsync(GPUMapMode.READ);
    session.assertActive();
    const result = new Uint32Array(readback.getMappedRange())[0];
    readback.unmap();
    check(result === value, 'GPU readback mismatch');
    if (signal) signal.abort();
    else session.dispose();
    check(!session.active, 'Session remained active after teardown');
    const lossReason = (await device.lost).reason;
    check(lossReason === 'destroyed', 'Session did not destroy its device');
    const { vendor, architecture, device: adapterDevice, description, isFallbackAdapter } = adapter.info;
    return { adapter: { vendor, architecture, device: adapterDevice, description, isFallbackAdapter }, supported, negotiated, result, lossReason };
  } finally {
    session.dispose();
  }
}

const receipt = async () => {
  const optional = await exercise(['timestamp-query'], new AbortController());
  const reopened = await exercise([]);
  return { optional, reopened };
};
receipt().then(result => { globalThis.gpuSmokeReceipt = { result }; }, error => {
  globalThis.gpuSmokeReceipt = { error: String(error) };
});
