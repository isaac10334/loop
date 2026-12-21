/** Trusted browser harness. JCO runs here on the linked Component, not on the server. */
import { generate } from '@bytecodealliance/jco/component';
import { createBrowserComponentRuntime } from '@loop-kit/host-browser';
import { exerciseVariants } from './variants.mjs';

async function translate(bytes, map) {
  const { files, imports } = await generate(bytes, {
    name: 'linked', map, instantiation: { tag: 'async' }, base64Cutoff: 0,
    noTypescript: true, noNodejsCompat: true,
  });
  const modules = new Map(files);
  return { imports, async instantiate(bindings) {
    // Probe the real host binding independently of whether this guest uses stderr.
    const stderr = bindings['wasi:cli/stderr@0.2.9'];
    if (stderr) {
      const error = await rejects(Promise.resolve().then(() => stderr.getStderr()), 'ambient stderr');
      if (!error.message?.startsWith('Denied WASI import:')) throw error;
    }
    const url = URL.createObjectURL(new Blob([modules.get('linked.js')], { type: 'text/javascript' }));
    try {
      const { instantiate } = await import(url);
      return await instantiate(name => WebAssembly.compile(modules.get(name)), bindings);
    } finally { URL.revokeObjectURL(url); }
  } };
}

async function rejects(promise, reason) {
  try { await promise; } catch (error) { return error; }
  throw Error(`Expected rejection: ${reason}`);
}

async function exercise() {
  const { pins, gpuId, lookupId, lookup, failureKey, events, variant } = await (await fetch('./inputs')).json();
  const artifact = async name => new Uint8Array(await (await fetch(`./${name}`)).arrayBuffer());
  const [receipt, component, program] = await Promise.all(['receipt', 'component', 'program'].map(artifact));
  const options = { receipt: { bytes: receipt, sha256: pins.receipt }, approvedProfileSha256: pins.profile,
    component, program, lookup: lookupId === '-' ? undefined : { importer: lookupId, entries: new Map(Object.entries(lookup)) },
    gpu: { importer: gpuId, platform: navigator.gpu }, translate };
  if (!options.gpu.platform) throw Error('WebGPU unavailable');
  const input = { sequence: 0n, elapsedUs: 0n, keys: [] };
  const launch = signal => createBrowserComponentRuntime({ ...options, signal });
  const changed = bytes => { const copy = bytes.slice(); copy[0] ^= 1; return copy; };
  await rejects(createBrowserComponentRuntime({ ...options, component: changed(component) }), 'component pin');
  await rejects(createBrowserComponentRuntime({ ...options, program: changed(program) }), 'program pin');
  await rejects(createBrowserComponentRuntime({ ...options, receipt: { ...options.receipt, bytes: changed(receipt) } }), 'receipt pin');
  await rejects(createBrowserComponentRuntime({ ...options, approvedProfileSha256: '0'.repeat(64) }), 'profile approval');
  await rejects(createBrowserComponentRuntime({ ...options, gpu: { ...options.gpu, importer: '' } }), 'GPU grant');
  const wrongLookup = options.lookup ? undefined : { importer: gpuId, entries: new Map() };
  await rejects(createBrowserComponentRuntime({ ...options, lookup: wrongLookup }), 'lookup grant');

  // Observe the actual queue, including the window after guest return but before GPU commit.
  const original = GPUQueue.prototype.submit;
  let submissions = 0;
  GPUQueue.prototype.submit = function(...args) { submissions++; return original.apply(this, args); };
  try {
    const controller = new AbortController();
    const cancelled = await launch(controller.signal);
    const frame = cancelled.frame(input, { readback: true });
    controller.abort();
    const cancellation = await rejects(frame, 'pending cancellation');
    if (cancellation !== controller.signal.reason) throw cancellation;
    await rejects(cancelled.frame(input), 'retired instance');
    cancelled.dispose();
    if (cancelled.active || submissions !== 0) throw Error('Cancelled work reached GPU queue');

    let guestError;
    if (failureKey) {
      const failing = await launch();
      try {
        const failure = await rejects(failing.frame({ ...input, keys: [failureKey] }), 'guest error');
        if (typeof failure.payload !== 'string' || failing.active || submissions !== 0) {
          throw Error(`Failed frame did not retire cleanly: ${failure}`);
        }
        guestError = failure.payload;
      } finally { failing.dispose(); }
    }
    const runtime = await launch();
    try {
      await rejects(runtime.frame({ ...input, sequence: 1n }), 'stale sequence');
      let result, commands = 0;
      for (const [index, event] of events.entries()) {
        const checkpoint = event.checkpoint === undefined ? undefined : Uint8Array.fromHex(event.checkpoint);
        result = await runtime.frame({ sequence: BigInt(index), elapsedUs: BigInt(event.elapsedUs ?? 0),
          keys: event.keys ?? [], pointer: event.pointer, checkpoint }, { readback: index === events.length - 1 });
        commands += result.commands;
      }
      if (!result.rgba || !commands || submissions !== events.length) throw Error('Expected one batch per frame and final readback');
      const receipt = { pins, width: runtime.width, height: runtime.height, commands, submissions, cancelledSubmissions: 0,
        guestError, response: result.response.toHex(), pixels: result.rgba.toBase64() };
      if (variant) {
        runtime.dispose();
        const reference = new Uint8Array(await crypto.subtle.digest('SHA-256', result.rgba)).toHex();
        receipt.shaderEdit = await exerciseVariants(options, variant, artifact, rejects, events.length, reference);
      }
      return receipt;
    } finally { runtime.dispose(); }
  } finally { GPUQueue.prototype.submit = original; }
}

exercise().then(result => { globalThis.receipt = { result }; }, error => {
  globalThis.receipt = { error: `${error.stack ?? error}${error.cause ? `: ${error.cause}` : ''}` };
});
