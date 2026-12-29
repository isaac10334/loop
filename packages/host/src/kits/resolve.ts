/** HK1 data extraction and lazy, import-free Rust planner. No module loading or hook activation. */
import type { HostKit, HostPlugin, InertConfig, Json, LoopConfig, ResolutionInputs, ResolvedHostPlan, TargetKind } from './contracts.js';
import type { BindingRequest, BindingReview } from './bindings.js';
import { binary } from './plan.generated.js';

/** A stable diagnostic code; an error never authorizes a fallback plan. */
export class HostPlanError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'HostPlanError';
  }
}
function fail(code: string, text: string): never { throw new HostPlanError(code, text); }

const limit = 1 << 20;
function instantiate() {
  const bytes = Uint8Array.from(atob(binary), c => c.charCodeAt(0));
  const { memory, hk1_buffer, hk1_call } = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
  if (!(memory instanceof WebAssembly.Memory) || typeof hk1_buffer !== 'function' || typeof hk1_call !== 'function')
    fail('E_ABI', 'Invalid HK1 module');
  return { memory, offset: hk1_buffer(), call: hk1_call, decoder: new TextDecoder('utf-8', { fatal: true }) };
}
let instance: ReturnType<typeof instantiate> | undefined;
function invoke(op: number, data: Json): string {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  if (bytes.length > limit) fail(op === 4 ? 'E_BINDING_LIMIT' : 'E_INPUT_BYTES', 'HK1 request exceeds 1 MiB');
  try {
    const { memory, offset, call, decoder } = instance ??= instantiate();
    new Uint8Array(memory.buffer, offset, limit).set(bytes);
    const n = call(op, bytes.length);
    if (!Number.isInteger(n) || !n || Math.abs(n) > limit) fail('E_ABI', 'Invalid HK1 response length');
    // Memory growth detaches the previous view. Decode before reusing scratch.
    const text = decoder.decode(new Uint8Array(memory.buffer, offset, Math.abs(n)));
    if (n > 0) return text;
    const { code, message } = JSON.parse(text);
    return fail(code, message);
  } catch (error) {
    if (error instanceof HostPlanError) throw error;
    instance = undefined;
    return fail('E_WASM', `HK1 unavailable: ${String(error)}`);
  }
}

function scalar(text: string): string {
  if (/[\uD800-\uDFFF]/u.test(text)) fail('E_DATA', 'Unpaired surrogate in HK1 string');
  return text;
}

type Position = 'config' | 'targets' | 'target' | 'kit' | 'plugins' | 'plugin' | 'data';
function child(parent: Position, key: string): Position {
  if (parent === 'config' && key === 'targets') return 'targets';
  if (parent === 'targets') return 'target';
  if (parent === 'target' && key === 'kit') return 'kit';
  if ((parent === 'kit' || parent === 'target') && key === 'plugins') return 'plugins';
  if (parent === 'plugins') return 'plugin';
  return 'data';
}

function extract(value: unknown, position: Position): Json {
  let nodes = 0;
  const seen = new Set<object>();
  function copy(v: unknown, depth: number, at: Position): Json {
    if (++nodes > 100000 || depth > 64) fail('E_DATA_BUDGET', 'Data exceeds HK1 depth/node budget');
    if (at !== 'data' && (!v || typeof v !== 'object' || Array.isArray(v) !== (at === 'targets' || at === 'plugins')))
      fail('E_SCHEMA', `Invalid ${at}`);
    if (typeof v === 'string') return scalar(v);
    if (v === null || typeof v === 'boolean') return v;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v !== 'object' || !v) fail('E_NONPORTABLE_CALLBACK', 'Only finite JSON data is portable');
    if (seen.has(v)) fail('E_DATA_CYCLE', 'Cyclic data');
    const array = Array.isArray(v);
    const proto = Object.getPrototypeOf(v);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null)
      fail('E_DATA_PROTOTYPE', 'Expected plain data');
    if (Object.getOwnPropertySymbols(v).length) fail('E_DATA', 'Symbol keys are not JSON');
    seen.add(v);
    const descriptors = Object.getOwnPropertyDescriptors(v);
    const result: Record<string, Json> | Json[] = array ? [] : {};
    const hooks: string[] = [];
    for (const [key, d] of Object.entries(descriptors)) {
      if (array && key === 'length') continue;
      if (!d.enumerable || !('value' in d)) fail('E_DATA_ACCESSOR', 'Accessors/nonenumerable data are forbidden');
      if (array && key !== String(result.length)) fail('E_DATA', 'Sparse arrays and named properties forbidden');
      if (at === 'plugin' && ['prepare', 'ready', 'quiesce'].includes(key)) {
        if (typeof d.value !== 'function') fail('E_SCHEMA', key);
        hooks.push(key);
        continue;
      }
      if (at === 'plugin' && key === 'hooks') fail('E_SCHEMA', 'Hook names are derived from callbacks');
      Object.defineProperty(result, scalar(key), {
        value: copy(d.value, depth + 1, child(at, key)), enumerable: true, writable: true, configurable: true,
      });
    }
    if (array && result.length !== descriptors.length!.value) fail('E_DATA', 'Sparse arrays forbidden');
    if (at === 'plugin') Object.assign(result, { hooks });
    seen.delete(v);
    return result;
  }
  return copy(value, 0, position);
}

/** Copy bounded finite plain data without invoking getters or toJSON. Not a sandbox for proxies. */
export function hostPlanData(value: unknown): Json { return extract(value, 'data'); }
/** Encode inert data using the native HK1 wire rule. */
export function canonicalHostJson(value: unknown): string { return invoke(0, hostPlanData(value)); }
/** Copy declarations, recording hook names rather than executable callbacks. */
export function extractHostConfig(config: LoopConfig): InertConfig {
  const data = extract(config, 'config');
  invoke(2, data);
  return data as unknown as InertConfig;
}
/** Validate declarations without activating trusted callbacks. */
export function defineConfig<const C extends LoopConfig>(config: C): C {
  extractHostConfig(config);
  return config;
}
/** Check plugin data before binding it to a kit. */
export function defineHostPlugin<K extends TargetKind>(plugin: HostPlugin<K>): HostPlugin<K> {
  extract(plugin, 'plugin');
  return plugin;
}
/** Validate a kit as a standalone target without activating it. */
export function defineHostKit<K extends TargetKind>(kit: HostKit<K>): HostKit<K> {
  extractHostConfig({ schemaVersion: 1, source: { manifest: './loop.package.json' }, targets: [
    { id: 'validation', kit, application: { specifier: './app.ts', export: 'start' } },
  ] });
  return kit;
}
/** Check the schema and identity of a detached plan before activation. Not module or authority verification. */
export function verifyHostPlan(value: unknown): ResolvedHostPlan {
  const data = hostPlanData(value);
  invoke(3, data);
  return data as unknown as ResolvedHostPlan;
}
/** Resolve caller-pinned inputs. A legacy SHA-256 callback is an independent check, never the identity owner. */
export function resolveHostPlan(config: InertConfig, inputs: ResolutionInputs, sha256?: (canonical: string) => string): ResolvedHostPlan {
  const plan: ResolvedHostPlan = JSON.parse(invoke(1, hostPlanData({ config, inputs })));
  if (sha256) {
    const { planId, provenance: _, ...projection } = plan;
    if (sha256(canonicalHostJson(projection)) !== planId) fail('E_PLAN_DIGEST', 'Independent HK1 digest mismatch');
  }
  return plan;
}

/**
 * Review a verified HK1 target and the caller's static observations. This
 * invokes no provider. Inspect explicit lock and grant changes before deciding
 * whether to authorize any work. Throws HostPlanError on drift or ambiguity.
 */
export function previewProviderBindings(request: BindingRequest): BindingReview {
  return JSON.parse(invoke(4, hostPlanData(request)));
}
