/** Compare real clean launches and a live edit for a repeatable, steady-state frame. */
import { createBrowserComponentRuntime } from '@loop-kit/host-browser';

const hash = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();
async function source(code) {
  const bytes = new TextEncoder().encode(code);
  return { bytes, sha256: await hash(bytes) };
}
function check(ok, reason) { if (!ok) throw Error(reason); }

export async function exerciseVariants(options, variant, artifact, rejects, frames, reference) {
  const [receipt, program] = await Promise.all([artifact('variant-receipt'), artifact('variant-program')]);
  const { shaders: a, ...layout } = JSON.parse(new TextDecoder().decode(options.program));
  const { shaders: b, ...other } = JSON.parse(new TextDecoder().decode(program));
  const changed = a.flatMap((text, i) => text === b[i] ? [] : [i]);
  check(changed.length === 1 && a.length === b.length && JSON.stringify(layout) === JSON.stringify(other),
    'A shader test requires identical layouts and one changed module');
  const [index] = changed;
  const affected = layout.pipelines.flatMap((p, i) => p.shader === index ? [i] : []);
  const [first, next, broken] = await Promise.all([a[index], b[index], 'fn invalid('].map(source));
  const shaderVariants = [first, next, broken].map(({ sha256 }) => ({ index, sha256 }));
  const open = input => createBrowserComponentRuntime({ ...input, gpu: { ...input.gpu, shaderVariants } });
  const step = async (runtime, sequence) => {
    const output = await runtime.frame({ sequence: BigInt(sequence), elapsedUs: 0n, keys: [] }, { readback: true });
    return hash(output.rgba);
  };
  const clean = await open({ ...options, receipt: { bytes: receipt, sha256: variant.receipt },
    approvedProfileSha256: variant.profile, program });
  let coldB, foreign;
  try {
    foreign = clean.shader(index);
    for (let i = 0; i < frames; i++) coldB = await step(clean, i);
    check(foreign.sha256 === next.sha256 && coldB !== reference, 'Clean B must visibly differ from A');
    const pending = clean.replaceShader(foreign, first);
    clean.dispose();
    await rejects(pending, 'disposed while replacing');
  } finally { clean.dispose(); }

  // Mutating caller-owned arrays immediately must not change the launch or later approval decisions.
  const copy = structuredClone({ component: options.component, receipt: options.receipt, program: options.program });
  const opening = open({ ...options, ...copy });
  for (const bytes of [copy.component, copy.receipt.bytes, copy.program]) bytes.fill(0);
  shaderVariants.length = 0;
  const live = await opening;
  const original = GPUDevice.prototype.createRenderPipeline, compute = GPUDevice.prototype.createComputePipeline;
  let builds = 0;
  GPUDevice.prototype.createRenderPipeline = function(...args) { builds++; return original.apply(this, args); };
  GPUDevice.prototype.createComputePipeline = function(...args) { builds++; return compute.apply(this, args); };
  try {
    const initial = live.shader(index);
    let sequence = 0, current;
    while (sequence < frames) current = await step(live, sequence++);
    check(current === reference, 'Live A differs from clean A');
    await rejects(live.replaceShader(foreign, next), 'foreign revision');
    await rejects(live.replaceShader(initial, { ...next, bytes: first.bytes }), 'mismatched shader pin');
    await rejects(live.replaceShader(initial, await source('// not granted')), 'unapproved shader');
    const failure = await rejects(live.replaceShader(initial, broken), 'invalid WGSL');
    check(failure.message.includes('WebGPU:') && live.shader(index) === initial && await step(live, sequence++) === reference,
      'Broken WGSL must preserve the active variant');
    builds = 0;
    const switching = live.replaceShader(initial, next);
    next.bytes.fill(0);
    await rejects(live.replaceShader(initial, first), 'concurrent replacement');
    const edit = await switching;
    check(!edit.cacheHit && builds === affected.length && String(edit.affected) === String(affected), 'Unexpected pipeline rebuild');
    check(await step(live, sequence++) === coldB, 'Live B differs from clean B');
    const rollback = await live.replaceShader(edit.version, first);
    check(rollback.cacheHit && builds === affected.length && await step(live, sequence++) === reference, 'Rollback missed cache or differed');
    await rejects(live.replaceShader(initial, first), 'stale revision after rollback');
    return { index, affected, builds, rollbackCacheHit: rollback.cacheHit, cleanA: reference, cleanB: coldB,
      revision: rollback.version.revision, program: variant.program };
  } finally {
    GPUDevice.prototype.createRenderPipeline = original;
    GPUDevice.prototype.createComputePipeline = compute;
    live.dispose();
  }
}
