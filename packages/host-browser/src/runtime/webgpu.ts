/** Ordered, offscreen RGBA8 execution. No ambient device or implicit canvas. */
import type { ProgramAdapter } from "./admission.js";
import type { GpuAdapterResource, GpuDeviceResource, GpuSession } from "../gpu.js";
import { usageBits, type Command, type Program } from "./program.js";

// Structural subset for DOM libraries that don't include WebGPU declarations.
interface BufferResource {
  destroy(): void;
  getMappedRange(): ArrayBuffer;
  mapAsync(mode: number): Promise<void>;
  unmap(): void;
}
interface Pass {
  setPipeline(pipeline: object): void;
  setBindGroup(index: number, group: object): void;
  end(): void;
}
interface Encoder {
  copyBufferToBuffer(src: BufferResource, from: number, dst: BufferResource, to: number, size: number): void;
  copyTextureToBuffer(src: object, dst: object, size: number[]): void;
  beginComputePass(): Pass & {
    dispatchWorkgroups(x: number, y: number, z: number): void;
    dispatchWorkgroupsIndirect(buffer: BufferResource, offset: number): void;
  };
  beginRenderPass(options: object): Pass & {
    draw(vertices: number, instances: number): void;
    drawIndirect(buffer: BufferResource, offset: number): void;
  };
  finish(): object;
}
export interface Device extends GpuDeviceResource, ProgramAdapter {
  pushErrorScope(filter: "validation" | "internal" | "out-of-memory"): void;
  popErrorScope(): Promise<{ message: string } | null>;
  createBuffer(descriptor: { size: number; usage: number; mappedAtCreation?: boolean }): BufferResource;
  createTexture(descriptor: object): { createView(): object; destroy(): void };
  createSampler(descriptor: object): object;
  createShaderModule(descriptor: object): object;
  createBindGroupLayout(descriptor: object): object;
  createBindGroup(descriptor: object): object;
  createPipelineLayout(descriptor: object): object;
  createComputePipeline(descriptor: object): object;
  createRenderPipeline(descriptor: object): object;
  createCommandEncoder(): Encoder;
  queue: { submit(commands: object[]): void; onSubmittedWorkDone(): Promise<void> };
}

type Session = GpuSession<GpuAdapterResource<Device>, Device>;

// Pop every scope even when an encoder throws. Never submit an invalid command buffer.
async function checked<T>(session: Session, issue: (device: Device) => T): Promise<T> {
  session.assertActive();
  const { device } = session;
  device.pushErrorScope("internal");
  device.pushErrorScope("out-of-memory");
  device.pushErrorScope("validation");
  try {
    return issue(device);
  } finally {
    const errors = await Promise.all([device.popErrorScope(), device.popErrorScope(), device.popErrorScope()]);
    session.assertActive();
    for (const error of errors) if (error) throw new Error(`WebGPU: ${error.message}`);
  }
}

export async function prepare(session: Session, program: Program) {
  const { width, height } = program;
  const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
  const { target, depth, readback, buffers, pipelines } = await checked(session, device => {
    const target = session.trackTexture(device.createTexture({
      size: [width, height], format: "rgba8unorm", usage: 0x10 | 0x01, // RENDER_ATTACHMENT | COPY_SRC
    }));
    const readback = session.trackBuffer(device.createBuffer({
      size: bytesPerRow * height, usage: 0x01 | usageBits["copy-dst"], // MAP_READ
    }));
    const buffers = program.buffers.map(({ size, usage }) => session.trackBuffer(device.createBuffer({
      size, usage: usage.reduce((mask, u) => mask | usageBits[u], 0),
    })));
    const depth = program.pipelines.some(p => p.kind === "render" && p.depth) ? session.trackTexture(device.createTexture({
      size: [width, height], format: "depth32float", usage: 0x10,
    })).createView() : undefined;
    const textures = program.textures.map(({ size, usage }) => session.trackTexture(device.createTexture({
      size, dimension: size[2] > 1 ? "3d" : "2d", format: "rgba8unorm",
      usage: usage.reduce((mask, u) => mask | (u === "sampled" ? 4 : 8), 0),
    })).createView());
    const samplers = program.samplers.map(mode => device.createSampler({ minFilter: mode, magFilter: mode }));
    const modules = program.shaders.map(code => device.createShaderModule({ code }));
    const pipelines = program.pipelines.map(p => {
      const module = modules[p.shader];
      const visibility = p.kind === "compute" ? 4 : 1 | 2; // COMPUTE or VERTEX | FRAGMENT
      const groupLayout = device.createBindGroupLayout({
        entries: p.bindings.map(entry => {
          const { binding, type } = entry;
          if ("buffer" in entry) return { binding, visibility, buffer: { type } };
          if ("sampler" in entry) return { binding, visibility, sampler: { type: "filtering" } };
          const viewDimension = program.textures[entry.texture].size[2] > 1 ? "3d" : "2d";
          return type === "texture" ? { binding, visibility, texture: { viewDimension } } : {
            binding, visibility, storageTexture: { viewDimension, access: "write-only", format: "rgba8unorm" },
          };
        }),
      });
      const group = device.createBindGroup({ layout: groupLayout,
        entries: p.bindings.map(entry => ({ binding: entry.binding, resource: "buffer" in entry ? { buffer: buffers[entry.buffer] }
          : "sampler" in entry ? samplers[entry.sampler] : textures[entry.texture] })),
      });
      const layout = device.createPipelineLayout({ bindGroupLayouts: [groupLayout] });
      const compile = (module: object) => p.kind === "compute"
        ? device.createComputePipeline({ layout, compute: { module, entryPoint: p.entry } })
        : device.createRenderPipeline({ layout, vertex: { module, entryPoint: p.vertex },
          depthStencil: p.depth ? { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" } : undefined,
          fragment: { module, entryPoint: p.fragment, targets: [{ format: "rgba8unorm" }] } });
      return { pipeline: compile(module), compile, group, useDepth: p.kind === "render" && p.depth };
    });
    return { target, depth, readback, buffers, pipelines };
  });

  // A standby is local to this device and its immutable layouts. Stage every dependent pipeline
  // before touching the active set; WebGPU validation errors arrive asynchronously.
  let standby: { index: number; code: string; passes: object[] } | undefined;
  async function stageShader(index: number, code: string) {
    const affected = program.pipelines.flatMap((p, i) => p.shader === index ? [i] : []);
    const cached = standby?.index === index && standby.code === code ? standby : undefined;
    const passes = cached?.passes ?? await checked(session, device => {
      const module = device.createShaderModule({ code });
      return affected.map(i => pipelines[i].compile(module));
    });
    return { affected, cacheHit: !!cached, commit() {
      session.assertActive();
      standby = { index, code: program.shaders[index], passes: affected.map(i => pipelines[i].pipeline) };
      affected.forEach((i, n) => { pipelines[i].pipeline = passes[n]; });
      program.shaders[index] = code;
    } };
  }

  const submit = async (commands: Command[], capture: boolean): Promise<Uint8Array | undefined> => {
    let upload: BufferResource | undefined;
    try {
      const batch = await checked(session, device => {
        const encoder = device.createCommandEncoder();
        // One staging allocation; queue.writeBuffer would move all writes before earlier passes.
        const size = commands.reduce((n, cmd) => cmd.tag === "write" ? n + cmd.val.data.length : n, 0);
        if (size) {
          upload = device.createBuffer({ size, usage: usageBits["copy-src"], mappedAtCreation: true });
          const mapped = new Uint8Array(upload.getMappedRange());
          let offset = 0;
          for (const cmd of commands) if (cmd.tag === "write") {
            mapped.set(cmd.val.data, offset);
            offset += cmd.val.data.length;
          }
          upload.unmap();
        }
        let cursor = 0, clear = true, clearDepth = true;
        for (const { tag, val } of commands) {
          if (tag === "write") {
            encoder.copyBufferToBuffer(upload!, cursor, buffers[val.buffer], Number(val.offset), val.data.length);
            cursor += val.data.length;
          } else if (tag === "copy") {
            encoder.copyBufferToBuffer(buffers[val.src], Number(val.srcOffset), buffers[val.dst], Number(val.dstOffset), Number(val.size));
          } else {
            const { pipeline, group } = pipelines[val.pipeline];
            if (tag === "dispatch" || tag === "dispatch-indirect") {
              const pass = encoder.beginComputePass();
              pass.setPipeline(pipeline);
              pass.setBindGroup(0, group);
              if (tag === "dispatch") pass.dispatchWorkgroups(val.x, val.y, val.z);
              else pass.dispatchWorkgroupsIndirect(buffers[val.buffer], Number(val.offset));
              pass.end();
            } else {
              const useDepth = pipelines[val.pipeline].useDepth;
              const pass = encoder.beginRenderPass({ colorAttachments: [{ view: target.createView(),
                loadOp: clear ? "clear" : "load", clearValue: [0, 0, 0, 0], storeOp: "store" }],
                depthStencilAttachment: useDepth ? { view: depth, depthLoadOp: clearDepth ? "clear" : "load",
                  depthStoreOp: "store", depthClearValue: 1 } : undefined });
              clear = false;
              if (useDepth) clearDepth = false;
              pass.setPipeline(pipeline);
              pass.setBindGroup(0, group);
              if (tag === "draw") pass.draw(val.vertices, val.instances);
              else pass.drawIndirect(buffers[val.buffer], Number(val.offset));
              pass.end();
            }
          }
        }
        if (capture) encoder.copyTextureToBuffer({ texture: target }, { buffer: readback, bytesPerRow }, [width, height]);
        return encoder.finish();
      });
      session.assertActive();
      try {
        await checked(session, device => device.queue.submit([batch]));
        session.assertActive();
        if (!capture) {
          await session.device.queue.onSubmittedWorkDone();
          session.assertActive();
          return;
        }
        await readback.mapAsync(1); // GPUMapMode.READ
        session.assertActive();
        try {
          const mapped = new Uint8Array(readback.getMappedRange());
          const rgba = new Uint8Array(width * height * 4);
          for (let y = 0; y < height; y++) {
            rgba.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
          }
          return rgba;
        } finally { readback.unmap(); }
      } catch (cause) {
        throw new Error("GPU submission may have committed; readback failed", { cause });
      }
    } finally {
      upload?.destroy();
    }
  };
  return { submit, stageShader };
}
