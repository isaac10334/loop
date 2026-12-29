/** Pinned, explicitly granted loopkit:runtime@0.1.0 application sessions. */
import { createGpuSession, type GpuAdapterResource, type GpuPlatform } from "../gpu.js";
import { admit, reviewed, type ProgramAdapter } from "./admission.js";
import { ceilings, check, integer, limit, parseProgram, stage, type Command } from "./program.js";
import { prepare, type Device } from "./webgpu.js";

const application = "loopkit:runtime/application@0.1.0";
const lookup = "loopkit:runtime/lookup@0.1.0";
const gpu = "loopkit:runtime/gpu@0.1.0";
const wasi = ["io/error", "io/poll", "io/streams", "clocks/monotonic-clock", "cli/environment", "cli/exit",
  "cli/stdout", "cli/stderr", "cli/stdin", "cli/terminal-input", "cli/terminal-output", "cli/terminal-stdin",
  "cli/terminal-stdout", "cli/terminal-stderr"].map(name => `wasi:${name}@0.2.9`);

/** Host-approved bytes. SHA-256 is lowercase hex, computed over the original binary or JSON, not a reserialization. */
export interface BrowserRuntimeArtifact {
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

/** A trusted translator loads only the supplied bytes, preserving exact import names via JCO's map.
 * Use explicit instantiation, synchronous calls and no guest WASI shim. See tooling/composed-browser.
 * The translator and generated JS glue are trusted host code, not guest imports. */
export interface BrowserComponentTranslation {
  readonly imports: readonly string[];
  instantiate(imports: Readonly<Record<string, object>>): Promise<unknown>;
}

/** Capabilities for one reviewed linked artifact. Pins must come from the host's trusted review,
 * not from the guest. The host trusts the pinned linker receipt; no browser relinking or grant union. */
export interface BrowserComponentOptions {
  /** Exact JSON output of `loop compose` and its independently pinned SHA-256. */
  readonly receipt: BrowserRuntimeArtifact;
  /** Independently approved profile digest (`--approve-plan`). */
  readonly approvedProfileSha256: string;
  /** Linked Component bytes and GPU v1 JSON (including WGSL) pinned by the receipt. */
  readonly component: Uint8Array;
  readonly program: Uint8Array;
  readonly gpu: {
    readonly importer: string;
    readonly platform: GpuPlatform<GpuAdapterResource<Device> & ProgramAdapter>;
    /** Program v1 accepts core WebGPU only. Required extensions are never silently downgraded. */
    readonly requiredFeatures?: readonly string[];
    /** Tighten the stock 256 MiB residency, 4096 commands, 4 MiB uploads and 16 group-zero slots. */
    readonly ceilings?: Partial<Readonly<ReturnType<typeof ceilings>>>;
    /** Optional host-only allowlist of at most 64 reviewed, fully linked WGSL variants. A pin
     * grants only its module index in this session. Include the initial pin to allow rollback. */
    readonly shaderVariants?: readonly BrowserShaderPin[];
  };
  /** An empty map grants calls but discloses no entries. Omit for an artifact without lookup. */
  readonly lookup?: { readonly importer: string; readonly entries: ReadonlyMap<string, number> };
  readonly translate: (component: Uint8Array, map: [string, string][]) => Promise<BrowserComponentTranslation>;
  readonly signal?: AbortSignal;
}

/** Frame sequence starts at 0; the host supplies dimensions from the pinned program. */
export interface BrowserComponentInput {
  readonly sequence: bigint;
  readonly elapsedUs: bigint;
  readonly keys: readonly string[];
  readonly pointer?: readonly [number, number];
  readonly checkpoint?: Uint8Array;
}

/** Copies owned by the caller. Pixels, when requested and submitted, are tightly packed top-down RGBA8. */
export interface BrowserComponentResult {
  readonly response: Uint8Array;
  readonly commands: number;
  readonly rgba?: Uint8Array;
}

/** A complete linked module's UTF-8 SHA-256 at one zero-based shader index (not a pipeline index). */
export interface BrowserShaderPin { readonly index: number; readonly sha256: string }

/** Frozen session-local identity. Reusing a version after a switch, even a rollback, is stale. */
export interface BrowserShaderVersion extends BrowserShaderPin { readonly revision: number }

/** Only pipelines referencing the changed module participate. An unchanged edit has no affected indices. */
export interface BrowserShaderChange {
  readonly version: BrowserShaderVersion;
  readonly affected: readonly number[];
  readonly cacheHit: boolean;
}

/** One serialized instance; no automatic retry. A failed guest call, invalid batch, loss or abort
 * retires the instance. Disposal cannot undo submissions, preempt synchronous Wasm or stop translation. */
export interface BrowserComponentRuntime {
  readonly active: boolean;
  readonly width: number;
  readonly height: number;
  /** Rejects stale or concurrent entry. A post-submit failure means effects may have committed. */
  frame(input: BrowserComponentInput, options?: { readback?: boolean }): Promise<BrowserComponentResult>;
  /** Read the currently installed revision. Only this exact object is accepted as the expected version. */
  shader(index: number): BrowserShaderVersion;
  /** Switch an approved complete WGSL module, preserving buffers, textures and instance state.
   * Serialized with frames. Rejects bad pins, invalid WGSL/layouts and stale or foreign versions
   * without disturbing the last good variant. Retains one inactive variant per session for rollback.
   * Function-slot linking and signature validation belong to the trusted authoring tool. */
  replaceShader(expected: BrowserShaderVersion, source: BrowserRuntimeArtifact): Promise<BrowserShaderChange>;
  /** Idempotently revoke imports and release the owned WebGPU session. */
  dispose(): void;
}

function snapshot(bytes: Uint8Array, max: number) {
  check(bytes instanceof Uint8Array && bytes.length > 0 && bytes.length <= max, "Invalid artifact size");
  return new Uint8Array(bytes);
}

async function digest(bytes: Uint8Array<ArrayBuffer>) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, b => b.toString(16).padStart(2, "0")).join("");
}

async function pinned(bytes: Uint8Array<ArrayBuffer>, sha256: string) {
  check(await digest(bytes) === sha256, "Artifact SHA-256 mismatch");
  return bytes;
}

// JCO maps thrown payloads to WIT err, but propagates Error as a trap. Even resource construction traps.
function denyWasi(name: string) {
  function denied(): never { throw new Error(`Denied WASI import: ${name}`); }
  return new Proxy(Object.create(null) as object, { get: () => denied });
}

const byteLength = (s: string) => new TextEncoder().encode(s).length;
const maxU64 = (1n << 64n) - 1n;

/** Verify pins, translate and instantiate a linked Component with only the reviewed runtime ports.
 * Intended for reviewed graphs: WIT lists are bounded after canonical lifting, not before allocation;
 * indirect arguments and shader time are not metered. Use a dedicated worker for forced interruption.
 * A signal closes the device and blocks a not-yet-submitted batch. Dispose on normal shutdown. */
export async function createBrowserComponentRuntime(options: BrowserComponentOptions): Promise<BrowserComponentRuntime> {
  const { signal, translate, gpu: { platform, importer, shaderVariants = [] }, approvedProfileSha256 } = options;
  signal?.throwIfAborted();
  const budget = ceilings(options.gpu.ceilings);
  const features = options.gpu.requiredFeatures ?? [];
  check(Array.isArray(features), "Invalid GPU feature requirements");
  limit("requiredFeatures", features.length, 0);
  // Snapshot every caller-owned byte and grant before the first await.
  const component = snapshot(options.component, 68 << 20);
  const source = snapshot(options.program, 8 << 20);
  check(Array.isArray(shaderVariants) && shaderVariants.length <= 64, "Too many shader approvals");
  const approved = shaderVariants.map(({ index, sha256 }) => {
    check(typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256), "Invalid shader pin");
    return { index: integer(index, 31), sha256 };
  });
  const lookupImporter = options.lookup?.importer;
  const entries = options.lookup && new Map(options.lookup.entries);
  if (entries) for (const [key, value] of entries) {
    check(typeof key === "string" && byteLength(key) <= 256, "Invalid lookup key");
    integer(value);
  }
  const receiptBytes = snapshot(options.receipt.bytes, 2 << 20);
  const receipt = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await pinned(receiptBytes, options.receipt.sha256)));
  const nodes: { id: string; sha256: string; bindings: Record<string, string> }[] = receipt.profile?.component;
  check(receipt.executed === false && receipt.profile?.version === 1 && Array.isArray(nodes) &&
    nodes.length > 0 && nodes.length <= 32 && new Set(nodes.map(n => n.id)).size === nodes.length &&
    /^[a-f0-9]{64}$/.test(approvedProfileSha256) && receipt.sha256 === approvedProfileSha256 &&
    receipt.bytes === component.length, "Invalid linker receipt or profile approval");
  const providers = new Map(nodes.map(node => [node.id, node]));
  const seen = new Set<string>(), visiting = new Set<string>();
  function visit(id: string) {
    if (seen.has(id)) return;
    const node = providers.get(id);
    check(node && typeof id === "string" && id.length && id !== "$host" && !visiting.has(id) &&
      typeof node.sha256 === "string" && /^[a-f0-9]{64}$/.test(node.sha256) &&
      node.bindings && typeof node.bindings === "object" && !Array.isArray(node.bindings), "Invalid provider closure or pin");
    visiting.add(id);
    for (const [port, target] of Object.entries(node.bindings)) {
      if (target === "$host") check(port === gpu || port === lookup || wasi.includes(port), "Unsupported host import");
      else visit(target);
    }
    visiting.delete(id);
    seen.add(id);
  }
  visit(receipt.profile.root);
  check(seen.size === nodes.length, "Unreachable provider");
  function owner(port: string) {
    const selected = nodes.filter(node => node.bindings[port] === "$host");
    check(selected.length <= 1 && selected.every(n => typeof n.id === "string" && n.id.length > 0), "Ambiguous grant");
    return selected[0]?.id;
  }
  check(typeof importer === "string" && owner(gpu) === importer && (!entries || typeof lookupImporter === "string") &&
    owner(lookup) === lookupImporter,
    "Runtime importer grant mismatch");
  const [bytes, json] = await Promise.all([
    pinned(component, receipt.componentSha256), pinned(source, receipt.profile.program?.sha256),
  ]);
  signal?.throwIfAborted();
  const program = parseProgram(json, budget);
  const groups = reviewed(program, receipt.profile.program.sha256, receipt.gpu);
  const { width, height } = program;
  check(approved.every(pin => pin.index < program.shaders.length), "Unknown shader index");
  const encoder = new TextEncoder();
  const versions: BrowserShaderVersion[] = await Promise.all(program.shaders.map(async (code, index) => Object.freeze({
    index, revision: 0, sha256: await digest(encoder.encode(code)),
  })));
  signal?.throwIfAborted();
  // Without map JCO drops versions from JS specifiers. Never match those aliases.
  const translation = await translate(bytes, [gpu, lookup, ...wasi].map(name => [name, name]));
  signal?.throwIfAborted();
  const names = new Set(translation.imports);
  check(names.size === translation.imports.length && names.has(gpu) && names.has(lookup) === !!entries,
    "Runtime imports and grants do not match");
  const imports: Record<string, object> = Object.create(null);
  for (const name of names) {
    if (name === lookup || name === gpu) continue;
    check(wasi.includes(name), `Unexpected Component import: ${name}`);
    imports[name] = denyWasi(name);
  }
  let dimension = 65535;
  function intersect({ limits }: ProgramAdapter) {
    const bounds = admit(program, groups, limits);
    dimension = Math.min(dimension, bounds.dimension);
    budget.uploadBytes = Math.min(budget.uploadBytes, bounds.uploadBytes);
  }
  const session = await createGpuSession({ gpu: { async requestAdapter() {
    const adapter = await platform.requestAdapter();
    if (adapter) intersect(adapter);
    return adapter;
  } }, signal });
  let entering = false, busy = false, invalid = false, sequence = 0n;
  let pending: Command[] | undefined, denial: unknown;
  if (entries) imports[lookup] = { get(key: string) {
    const value = entries.get(key);
    if (!entering || !session.active || byteLength(key) > 256 || value === undefined) throw "E_LOOKUP_DENIED";
    return value;
  } };
  imports[gpu] = { submit(commands: Command[]) {
    try {
      check(entering && session.active && !invalid && !pending, "Invalid submit");
      pending = stage(program, commands, budget, dimension);
    } catch (error) {
      denial ??= error;
      invalid = true;
      throw "E_FRAME_BATCH";
    }
  } };
  try {
    intersect(session.device);
    const { submit, stageShader } = await prepare(session, program);
    session.assertActive();
    const exports = await translation.instantiate(imports) as Record<string, { frame(input: BrowserComponentInput): unknown }>;
    session.assertActive();
    check(!invalid && typeof exports?.[application]?.frame === "function", "Invalid application instance");
    return {
      width, height,
      get active() { return session.active; },
      dispose: session.dispose,
      shader(index) {
        session.assertActive();
        return versions[integer(index, versions.length - 1)];
      },
      async replaceShader(expected, { bytes, sha256 }) {
        session.assertActive();
        const index = integer(expected.index, versions.length - 1);
        check(!busy && versions[index] === expected, "Busy or stale shader revision");
        check(approved.some(pin => pin.index === index && pin.sha256 === sha256), "Shader variant not approved");
        busy = true;
        try {
          const copy = await pinned(snapshot(bytes, 1 << 20), sha256);
          session.assertActive();
          const code = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(copy);
          const total = program.shaders.reduce((sum, s, i) => i === index ? sum : sum + encoder.encode(s).length, copy.length);
          check(code.trim() && total <= 1 << 20, "Invalid replacement WGSL size");
          if (program.shaders[index] === code) return { version: expected, affected: [], cacheHit: false };
          const staged = await stageShader(index, code);
          const version = Object.freeze({ index, revision: expected.revision + 1, sha256 });
          staged.commit();
          versions[index] = version;
          return { version, affected: staged.affected, cacheHit: staged.cacheHit };
        } finally { busy = false; }
      },
      async frame(input, { readback = false } = {}) {
        session.assertActive();
        check(!busy && input.sequence === sequence && sequence < maxU64, "Concurrent, stale or exhausted frame");
        check(typeof input.elapsedUs === "bigint" && input.elapsedUs >= 0n && input.elapsedUs <= maxU64 &&
          Array.isArray(input.keys) && input.keys.length <= 256 && input.keys.every(k => typeof k === "string" && byteLength(k) <= 128) &&
          (input.pointer === undefined || (input.pointer.length === 2 && input.pointer.every(n => Number.isFinite(Math.fround(n))))) &&
          (input.checkpoint === undefined || (input.checkpoint instanceof Uint8Array && input.checkpoint.length <= 256 << 10)),
        "Invalid frame input");
        busy = true;
        try {
          const event = { ...input, width, height };
          entering = true;
          const answer = exports[application].frame(event);
          entering = false;
          session.assertActive();
          check(!invalid && answer instanceof Uint8Array && answer.length <= 256 << 10, "Invalid frame result or batch");
          const response = new Uint8Array(answer);
          const commands = pending?.length ?? 0;
          const rgba = pending && await submit(pending, readback);
          sequence++;
          return { response, commands, rgba };
        } catch (error) {
          session.dispose();
          throw denial ?? error;
        } finally {
          entering = busy = false;
          pending = undefined;
        }
      },
    };
  } catch (error) {
    session.dispose();
    throw error;
  }
}
