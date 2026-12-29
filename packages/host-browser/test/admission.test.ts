import { expect, test } from "bun:test";
import { createBrowserComponentRuntime, type BrowserComponentOptions } from "../src/index.js";

import { parseProgram, stage } from "../src/runtime/program.js";
import { admit, core, reviewed } from "../src/runtime/admission.js";

const gpu = "loopkit:runtime/gpu@0.1.0";
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const hash = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

function fixture() {
  const component = new Uint8Array([1]);
  const program = encode({
    version: 1, width: 4, height: 4,
    buffers: [{size: 16, usage: ["storage", "copy-dst"]}],
    shaders: ["@compute @workgroup_size(4) fn main() {}"],
    pipelines: [{kind: "compute", shader: 0, entry: "main", bindings: [{type: "storage", binding: 2, buffer: 0}]}],
  });
  const receipt = {
    executed: false, sha256: "a".repeat(64), componentSha256: hash(component), bytes: component.length,
    profile: {version: 1, root: "app", component: [
      {id: "app", sha256: hash(component), bindings: {[gpu]: "$host", service: "lib"}},
      {id: "lib", sha256: "b".repeat(64), bindings: {}},
    ], program: {sha256: hash(program)}},
    gpu: {programSha256: hash(program), residentBytes: 80, requiredFeatures: [] as string[],
      pipelines: [{kind: "compute", entry: "main", workgroupSize: [4,1,1]}]},
  };
  const calls = {devices: 0, translations: 0};
  const limits = {...core, maxStorageBuffersPerShaderStage: 0};
  const adapter = {limits, async requestDevice(): Promise<never> {
    calls.devices++;
    throw Error("unexpected device");
  }};
  const options = (): BrowserComponentOptions => {
    const bytes = encode(receipt);
    return {receipt: {bytes, sha256: hash(bytes)}, approvedProfileSha256: receipt.sha256, component, program,
      gpu: {importer: "app", platform: {requestAdapter: async () => adapter}},
      translate: async () => { calls.translations++; return {imports: [gpu], instantiate: async () => ({})}; }};
  };
  return {options, calls, limits, receipt};
}

test("refuse an insufficient adapter before device creation", async () => {
  const f = fixture();
  await expect(createBrowserComponentRuntime(f.options())).rejects.toThrow("maxStorageBuffersPerShaderStage requested=1 available=0");
  expect(f.calls.devices).toBe(0);
});

test.each([
  ["entry", (f: ReturnType<typeof fixture>) => { f.receipt.gpu.pipelines[0].entry = "other"; }, "Unreviewed compute entry"],
  ["stale program", (f: ReturnType<typeof fixture>) => { f.receipt.gpu.programSha256 = "0".repeat(64); }, "stale GPU admission"],
  ["feature", (f: ReturnType<typeof fixture>) => { f.receipt.gpu.requiredFeatures = ["shader-f16"]; }, "requiredFeatures requested=1 available=0"],
  ["provider", (f: ReturnType<typeof fixture>) => { f.receipt.profile.component[1].sha256 = "stale"; }, "provider closure"],
  ["missing provider", (f: ReturnType<typeof fixture>) => { f.receipt.profile.component.pop(); }, "provider closure"],
] as const)("deny %s before translation", async (_, change, reason) => {
  const f = fixture();
  change(f);
  await expect(createBrowserComponentRuntime(f.options())).rejects.toThrow(reason);
  expect(f.calls).toEqual({devices: 0, translations: 0});
});

test.each([
  [{residentBytes: 79}, "residentBytes requested=80 available=79"],
  [{bindingSlots: 2}, "bindingSlots requested=3 available=2"],
  [{uploadBytes: 4194305}, "uploadBytes requested=4194305 available=4194304"],
  [{commands: 4097}, "commands requested=4097 available=4096"],
] as const)("host may only tighten ceilings %j", async (ceilings, reason) => {
  const f = fixture(), options = f.options();
  await expect(createBrowserComponentRuntime({...options, gpu: {...options.gpu, ceilings}})).rejects.toThrow(reason);
  expect(f.calls).toEqual({devices: 0, translations: 0});
});

test.each([
  ["maxComputeWorkgroupStorageSize", 16383, 16384],
  ["maxComputeWorkgroupSizeX", 3, 4],
  ["maxComputeInvocationsPerWorkgroup", 3, 4],
  ["maxStorageBufferBindingSize", 15, 16],
  ["maxBufferSize", 1023, 1024],
  ["maxTextureDimension2D", 3, 4],
  ["maxBindingsPerBindGroup", 2, 3],
] as const)("adapter %s checked before allocation", async (key, available, requested) => {
  const f = fixture();
  Object.assign(f.limits, {maxStorageBuffersPerShaderStage: 1, [key]: available});
  await expect(createBrowserComponentRuntime(f.options())).rejects.toThrow(`${key} requested=${requested} available=${available}`);
  expect(f.calls.devices).toBe(0);
});

function live() {
  const f = fixture(), options = f.options(), controller = new AbortController();
  let lose!: (reason: object) => void;
  const destroyed = {device: 0, resources: 0};
  const resource = () => ({destroy() { destroyed.resources++; }});
  const device = {
    limits: {...core}, lost: new Promise<object>(r => { lose = r; }),
    destroy() { destroyed.device++; },
    pushErrorScope() {}, async popErrorScope() { return null; },
    createBuffer: resource, createTexture: resource, createShaderModule() {},
    createBindGroupLayout() {}, createBindGroup() {}, createPipelineLayout() {}, createComputePipeline() {},
  };
  const adapter = {limits: core, requestDevice: async () => device};
  const platform = {requestAdapter: async () => adapter} as unknown as BrowserComponentOptions["gpu"]["platform"];
  const open = (commands?: unknown[]) => createBrowserComponentRuntime({
    ...options, signal: controller.signal,
    gpu: {...options.gpu, platform, ceilings: {commands: 1, uploadBytes: 4}},
    translate: async () => ({imports: [gpu], instantiate: async imports => ({
      "loopkit:runtime/application@0.1.0": {frame() {
        if (commands) (imports[gpu] as {submit(batch: unknown[]): void}).submit(commands);
        return new Uint8Array();
      }},
    })}),
  });
  return {open, device, destroyed, lose, controller};
}

const input = {sequence: 0n, elapsedUs: 0n, keys: []};
test("device may be narrower than its adapter and is unwound before resource creation", async () => {
  const f = live();
  f.device.limits.maxStorageBuffersPerShaderStage = 0;
  await expect(f.open()).rejects.toThrow("requested=1 available=0");
  expect(f.destroyed).toEqual({device: 1, resources: 0});
});

test.each(["loss", "revoke"])("%s retires the runtime and all handles exactly once", async action => {
  const f = live(), runtime = await f.open();
  const token = runtime.shader(0);
  await runtime.frame(input);
  await expect(runtime.frame(input)).rejects.toThrow("stale");
  if (action === "loss") f.lose({});
  else f.controller.abort();
  await Promise.resolve();
  expect(runtime.active).toBe(false);
  expect(() => runtime.shader(0)).toThrow();
  await expect(runtime.replaceShader(token, {bytes: new Uint8Array(), sha256: ""})).rejects.toThrow();
  runtime.dispose();
  expect(f.destroyed).toEqual({device: 1, resources: 3});
});

test("per-batch overflow retires before encoding and reports the denied count", async () => {
  const write = {tag: "write", val: {buffer: 0, offset: 0n, data: new Uint8Array(8)}};
  for (const [commands, reason] of [
    [[write], "uploadBytes requested=8 available=4"], [[write, write], "commands requested=2 available=1"],
  ] as const) {
    const f = live(), runtime = await f.open([...commands]);
    await expect(runtime.frame(input)).rejects.toThrow(reason);
    expect(f.destroyed).toEqual({device: 1, resources: 3});
  }
});

test("render stages are pinned in order and require a supported color attachment", () => {
  const p = parseProgram(encode({
    version: 1, width: 1, height: 1, buffers: [],
    shaders: ["@vertex fn vs()->@builtin(position) vec4f{return vec4f();} @fragment fn fs()->@location(0) vec4f{return vec4f();}"],
    pipelines: [{kind: "render", shader: 0, vertex: "vs", fragment: "fs", bindings: []}],
  }));
  const gpu = {programSha256: "0".repeat(64), residentBytes: 4, requiredFeatures: [],
    pipelines: [{kind: "render" as const, vertex: "vs", fragment: "fs"}]};
  const reflection = reviewed(p, gpu.programSha256, gpu);
  expect(() => admit(p, reflection, {...core, maxColorAttachments: 0})).toThrow("maxColorAttachments requested=1 available=0");
  expect(() => admit(p, reflection, {...core, maxColorAttachmentBytesPerSample: 7})).toThrow("requested=8 available=7");
  Object.assign(gpu.pipelines[0], {vertex: "fs", fragment: "vs"});
  expect(() => reviewed(p, gpu.programSha256, gpu)).toThrow("Unreviewed render entry");
});

test("the unchanged stock budget accepts exact boundaries and refuses one more aligned write", () => {
  const bytes = fixture().options().program;
  const descriptor = JSON.parse(new TextDecoder().decode(bytes));
  descriptor.buffers[0].size = (256 << 20) - 64;
  const program = parseProgram(encode(descriptor));
  descriptor.buffers[0].size += 4;
  expect(() => parseProgram(encode(descriptor))).toThrow("residentBytes requested=268435460 available=268435456");
  const write = {tag: "write" as const, val: {buffer: 0, offset: 0n, data: new Uint8Array(4 << 20)}};
  expect(stage(program, [write])).toHaveLength(1);
  expect(() => stage(program, [write, {...write, val: {...write.val, data: new Uint8Array(4)}}])).toThrow("uploadBytes requested=4194308 available=4194304");
});
