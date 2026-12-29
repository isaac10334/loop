/** Validation for the reviewed GPU program and the WIT command batch, before encoding. */
export const usageBits = { "copy-src": 4, "copy-dst": 8, uniform: 64, storage: 128, indirect: 256 };
type Usage = keyof typeof usageBits;
type Binding = { binding: number } & (
  { buffer: number; type: "storage" | "read-only-storage" | "uniform" } |
  { texture: number; type: "texture" | "storage-texture" } |
  { sampler: number; type: "sampler" }
);
type Pipeline = { shader: number; bindings: Binding[] } & (
  { kind: "compute"; entry: string } | { kind: "render"; vertex: string; fragment: string; depth?: boolean }
);
export interface Program {
  version: 1;
  width: number;
  height: number;
  buffers: { size: number; usage: Usage[] }[];
  textures: { size: [number, number, number]; usage: ("sampled" | "storage")[] }[];
  samplers: ("linear" | "nearest")[];
  shaders: string[];
  pipelines: Pipeline[];
}

export function check(valid: unknown, message: string): asserts valid {
  if (!valid) throw new Error(message);
}

function fields(value: unknown, names: string[]) {
  check(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key)),
  `Expected fields: ${names.join(", ")}`);
}

export function integer(n: number, max = 0xffff_ffff, min = 0): number {
  check(Number.isSafeInteger(n) && n >= min && n <= max, `Expected integer in ${min}..${max}`);
  return n;
}

function list(value: unknown, max: number, min = 0) {
  check(Array.isArray(value) && value.length >= min && value.length <= max, `Expected ${min}..${max} entries`);
}

function at<T>(entries: T[], index: number): T {
  return entries[integer(index, entries.length - 1)];
}

export const defaults = { residentBytes: 256 << 20, commands: 4096, uploadBytes: 4 << 20, bindingSlots: 16 };

export function limit(name: string, requested: number, available: number) {
  check(requested <= available, `E_GPU_LIMIT: ${name} requested=${requested} available=${available}`);
}

export function ceilings(input: Partial<typeof defaults> = {}) {
  const result = { ...defaults };
  for (const key of Object.keys(result) as (keyof typeof defaults)[]) {
    const value = input[key];
    if (value !== undefined) {
      limit(key, integer(value, Number.MAX_SAFE_INTEGER), defaults[key]);
      result[key] = value;
    }
  }
  return result;
}

export function parseProgram(bytes: Uint8Array, budget = defaults): Program & {residentBytes: number} {
  const p: Program = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (p.textures === undefined) p.textures = [];
  if (p.samplers === undefined) p.samplers = [];
  fields(p, ["version", "width", "height", "buffers", "textures", "samplers", "shaders", "pipelines"]);
  check(p.version === 1, "Unsupported program version");
  let resident = integer(p.width, 4096, 1) * integer(p.height, 4096, 1) * 4;
  list(p.buffers, 64);
  for (const buffer of p.buffers) {
    fields(buffer, ["size", "usage"]);
    limit("residentBytes", integer(buffer.size, Number.MAX_SAFE_INTEGER, 4), budget.residentBytes);
    resident += buffer.size;
    check(buffer.size % 4 === 0, "Unaligned allocation");
    list(buffer.usage, 5, 1);
    check(buffer.usage.every(u => typeof u === "string" && Object.hasOwn(usageBits, u)) &&
      new Set(buffer.usage).size === buffer.usage.length, "Invalid buffer usage");
  }
  list(p.samplers, 16);
  check(p.samplers.every(s => s === "linear" || s === "nearest"), "Invalid sampler");
  list(p.textures, 32);
  for (const texture of p.textures) {
    fields(texture, ["size", "usage"]);
    list(texture.size, 3, 3);
    list(texture.usage, 2, 1);
    check(texture.usage.every(u => u === "sampled" || u === "storage") &&
      new Set(texture.usage).size === texture.usage.length, "Invalid texture usage");
    const max = texture.size[2] > 1 ? 2048 : 4096;
    resident += texture.size.reduce((size, n) => size * integer(n, max, 1), 4);
  }
  list(p.shaders, 32, 1);
  let sourceBytes = 0;
  for (const shader of p.shaders) {
    check(typeof shader === "string" && shader.trim(), "Missing WGSL");
    sourceBytes += new TextEncoder().encode(shader).length;
    check(sourceBytes <= 1 << 20, "WGSL budget exceeded");
  }
  list(p.pipelines, 64, 1);
  for (const pipeline of p.pipelines) {
    check(pipeline?.kind === "compute" || pipeline?.kind === "render", "Unknown pipeline kind");
    if (pipeline.kind === "render") {
      if (pipeline.depth === undefined) pipeline.depth = false;
      check(typeof pipeline.depth === "boolean", "Invalid depth setting");
    }
    fields(pipeline, ["kind", "shader", "bindings", ...(pipeline.kind === "compute" ? ["entry"] : ["vertex", "fragment", "depth"])]);
    at(p.shaders, pipeline.shader);
    for (const name of pipeline.kind === "compute" ? [pipeline.entry] : [pipeline.vertex, pipeline.fragment]) {
      check(typeof name === "string" && name.trim() && !name.includes("\0") && new TextEncoder().encode(name).length <= 256,
        "Invalid entry point");
    }
    list(pipeline.bindings, 16);
    const slots = new Set<number>(), bound = new Set<string>();
    for (const entry of pipeline.bindings) {
      limit("bindingSlots", integer(entry.binding) + 1, budget.bindingSlots);
      check(!slots.has(entry.binding), "Duplicate binding");
      slots.add(entry.binding);
      let resource: string;
      if (entry.type === "texture" || entry.type === "storage-texture") {
        fields(entry, ["binding", "texture", "type"]);
        const storage = entry.type === "storage-texture";
        check((!storage || pipeline.kind === "compute") &&
          at(p.textures, entry.texture).usage.includes(storage ? "storage" : "sampled"), "Invalid texture binding");
        resource = `texture:${entry.texture}`;
      } else if (entry.type === "sampler") {
        fields(entry, ["binding", "sampler", "type"]);
        at(p.samplers, entry.sampler);
        resource = `sampler:${entry.sampler}`;
      } else {
        fields(entry, ["binding", "buffer", "type"]);
        check((entry.type === "uniform" || entry.type === "read-only-storage" ||
          (entry.type === "storage" && pipeline.kind === "compute")) &&
          at(p.buffers, entry.buffer).usage.includes(entry.type === "uniform" ? "uniform" : "storage"), "Invalid buffer binding");
        resource = `buffer:${entry.buffer}`;
      }
      check(!bound.has(resource), "Repeated bound resource");
      bound.add(resource);
    }
  }
  if (p.pipelines.some(v => v.kind === "render" && v.depth)) resident += p.width * p.height * 4;
  limit("residentBytes", resident, budget.residentBytes);
  return { ...p, residentBytes: resident };
}

/** JCO's lifted variant shape. u64 offsets stay bigint until bounds have been checked. */
export type Command =
  | { tag: "write"; val: { buffer: number; offset: bigint; data: Uint8Array } }
  | { tag: "dispatch"; val: { pipeline: number; x: number; y: number; z: number } }
  | { tag: "draw"; val: { pipeline: number; vertices: number; instances: number } }
  | { tag: "draw-indirect" | "dispatch-indirect"; val: { pipeline: number; buffer: number; offset: bigint } }
  | { tag: "copy"; val: { src: number; dst: number; srcOffset: bigint; dstOffset: bigint; size: bigint } };

export function stage(p: Program, commands: Command[], budget = defaults, dimension = 65535): Command[] {
  check(Array.isArray(commands) && commands.length > 0, "Expected a nonempty batch");
  limit("commands", commands.length, budget.commands);
  let uploads = 0, copies = 0, groups = 0, vertices = 0;
  function range(index: number, usage: Usage, offset: bigint, size: bigint) {
    const buffer = at(p.buffers, index);
    check(buffer.usage.includes(usage) && offset >= 0n && offset % 4n === 0n && size > 0n &&
      size % 4n === 0n && offset + size <= BigInt(buffer.size), `Invalid ${usage} buffer range`);
  }
  for (const { tag, val } of commands) {
    if (tag === "write") {
      check(val.data instanceof Uint8Array, "Expected bytes");
      range(val.buffer, "copy-dst", val.offset, BigInt(val.data.length));
      uploads += val.data.length;
      limit("uploadBytes", uploads, budget.uploadBytes);
    } else if (tag === "copy") {
      check(val.src !== val.dst, "Copy requires distinct buffers");
      range(val.src, "copy-src", val.srcOffset, val.size);
      range(val.dst, "copy-dst", val.dstOffset, val.size);
      copies += Number(val.size);
      check(copies <= 256 << 20, "Copy budget exceeded");
    } else {
      const pipeline = at(p.pipelines, val.pipeline);
      const compute = tag === "dispatch" || tag === "dispatch-indirect";
      check(pipeline.kind === (compute ? "compute" : "render"), "Wrong pipeline kind");
      if (tag === "dispatch") {
        for (const n of [val.x, val.y, val.z]) limit("maxComputeWorkgroupsPerDimension", integer(n, 0xffff_ffff, 1), dimension);
        groups += val.x * val.y * val.z;
        check(groups <= 1 << 24, "Dispatch budget exceeded");
      } else if (tag === "draw") {
        vertices += integer(val.vertices, 0xffff_ffff, 1) * integer(val.instances, 0xffff_ffff, 1);
        check(vertices <= 1 << 26, "Draw budget exceeded");
      } else {
        check(tag === "draw-indirect" || tag === "dispatch-indirect", "Unknown command");
        range(val.buffer, "indirect", val.offset, compute ? 12n : 16n);
        check(!pipeline.bindings.some(b => b.type === "storage" && b.buffer === val.buffer), "Writable indirect arguments");
      }
    }
  }
  return structuredClone(commands);
}
