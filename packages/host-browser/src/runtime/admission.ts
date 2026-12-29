/** Program v1 uses a descriptor-free WebGPU device. Never negotiate above its core limits. */
import { check, integer, limit, type Program } from "./program.js";

export const core = {
  maxTextureDimension2D: 4096, maxTextureDimension3D: 2048,
  maxBufferSize: 256 << 20, maxUniformBufferBindingSize: 65536, maxStorageBufferBindingSize: 128 << 20,
  maxBindingsPerBindGroup: 16, maxBindGroups: 4,
  maxColorAttachments: 8, maxColorAttachmentBytesPerSample: 32, maxInterStageShaderVariables: 16,
  maxComputeWorkgroupStorageSize: 16384,
  maxUniformBuffersPerShaderStage: 12, maxStorageBuffersPerShaderStage: 8,
  maxStorageTexturesPerShaderStage: 4, maxSampledTexturesPerShaderStage: 16, maxSamplersPerShaderStage: 16,
  maxComputeWorkgroupSizeX: 256, maxComputeWorkgroupSizeY: 256, maxComputeWorkgroupSizeZ: 64,
  maxComputeInvocationsPerWorkgroup: 256, maxComputeWorkgroupsPerDimension: 65535,
};
type Limits = Readonly<typeof core>;
type Reflection = {
  programSha256: string;
  residentBytes: number;
  requiredFeatures: string[];
  pipelines: ({kind: "compute"; entry: string; workgroupSize: number[]} |
    {kind: "render"; vertex: string; fragment: string})[];
};

// The trusted linker validates WGSL, entry stages and resource layouts. WebGPU itself
// does not expose reflection before device creation. Never infer an ABI from source text.
export function reviewed(p: Program & {residentBytes: number}, sha256: string, gpu: Reflection) {
  check(gpu?.programSha256 === sha256 && gpu.residentBytes === p.residentBytes && Array.isArray(gpu.pipelines) &&
    gpu.pipelines.length === p.pipelines.length, "Missing or stale GPU admission receipt");
  check(Array.isArray(gpu.requiredFeatures), "Missing GPU features");
  limit("requiredFeatures", gpu.requiredFeatures.length, 0);
  return p.pipelines.map((pipeline, i) => {
    const r = gpu.pipelines[i];
    if (pipeline.kind === "render") {
      check(r?.kind === "render" && pipeline.vertex === r.vertex && pipeline.fragment === r.fragment,
        "Unreviewed render entry");
      return;
    }
    check(r?.kind === "compute" && pipeline.entry === r.entry && Array.isArray(r.workgroupSize) &&
      r.workgroupSize.length === 3, "Unreviewed compute entry");
    return r.workgroupSize.map(n => integer(n, 0xffff_ffff, 1));
  });
}

export function admit(p: Program, groups: ReturnType<typeof reviewed>, limits: Limits) {
  const available = (key: keyof Limits) => Math.min(core[key], integer(limits?.[key], Number.MAX_SAFE_INTEGER));
  const checkLimit = (key: keyof Limits, count: number) => limit(key, count, available(key));
  checkLimit("maxBindGroups", 1);
  checkLimit("maxTextureDimension2D", Math.max(p.width, p.height));
  checkLimit("maxBufferSize", Math.ceil(p.width * 4 / 256) * 256 * p.height); // padded readback
  for (const b of p.buffers) checkLimit("maxBufferSize", b.size);
  for (const t of p.textures) checkLimit(t.size[2] > 1 ? "maxTextureDimension3D" : "maxTextureDimension2D", Math.max(...t.size));
  for (const [i, pipeline] of p.pipelines.entries()) {
    const group = groups[i];
    if (group) {
      // The linker verifies shared storage against this core floor. It does not
      // serialize the usage of each workgroup variable in the receipt.
      checkLimit("maxComputeWorkgroupStorageSize", core.maxComputeWorkgroupStorageSize);
      const [x, y, z] = group;
      checkLimit("maxComputeWorkgroupSizeX", x);
      checkLimit("maxComputeWorkgroupSizeY", y);
      checkLimit("maxComputeWorkgroupSizeZ", z);
      checkLimit("maxComputeInvocationsPerWorkgroup", x * y * z);
    } else {
      checkLimit("maxInterStageShaderVariables", core.maxInterStageShaderVariables);
      checkLimit("maxColorAttachments", 1);
      checkLimit("maxColorAttachmentBytesPerSample", 8);
    }
    // Layout visibility spans both render stages, or just compute.
    const counts = {maxStorageBuffersPerShaderStage: 0, maxUniformBuffersPerShaderStage: 0,
      maxStorageTexturesPerShaderStage: 0, maxSampledTexturesPerShaderStage: 0, maxSamplersPerShaderStage: 0};
    for (const b of pipeline.bindings) {
      checkLimit("maxBindingsPerBindGroup", b.binding + 1);
      if ("buffer" in b) {
        checkLimit(b.type === "uniform" ? "maxUniformBufferBindingSize" : "maxStorageBufferBindingSize", p.buffers[b.buffer].size);
        if (b.type === "uniform") counts.maxUniformBuffersPerShaderStage++;
        else counts.maxStorageBuffersPerShaderStage++;
      } else if (b.type === "sampler") counts.maxSamplersPerShaderStage++;
      else if (b.type === "texture") counts.maxSampledTexturesPerShaderStage++;
      else counts.maxStorageTexturesPerShaderStage++;
    }
    for (const key of Object.keys(counts) as (keyof typeof counts)[]) checkLimit(key, counts[key]);
  }
  return {dimension: available("maxComputeWorkgroupsPerDimension"), uploadBytes: available("maxBufferSize")};
}

export type ProgramAdapter = {readonly limits: Limits};
