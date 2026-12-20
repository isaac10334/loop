import { createGpuSession } from '@loop-kit/host-browser';
import { MaterialCache } from './material-cache.js';
import type { Material, MaterialMode } from './material-cache.js';
export type { Material, MaterialMode } from './material-cache.js';

/** Trusted host-only injection, intended for compilation-failure tests; never expose to guests. */
export type MaterialTestHooks = {
  platform?: Platform;
  moduleFactory?: (
    device: { createShaderModule(d: unknown): unknown },
    mode: MaterialMode,
    reviewedModule: unknown,
  ) => unknown;
  capacity?: number;
};
import {
  ATLAS_BYTES,
  CAPACITY,
  RECORD_BYTES,
  SLOT_VERTICES,
  STRIDE,
  changed,
  gridIndices,
  ranges,
  sceneUniform,
} from './field-logic.js';
import type { Camera, FieldPage } from './field-logic.js';
export type { FieldPage } from './field-logic.js';

// Frozen SDK deliberately abstracts WebGPU lifetime rather than declaring the WebGPU API.
// These narrow local structural types avoid requiring an installed @webgpu/types package.
type Buffer = {
  destroy(): void;
  mapAsync(mode: number): Promise<void>;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
};
type Texture = { destroy(): void; createView(): unknown };
type Device = {
  lost: PromiseLike<{ message?: string }>;
  destroy(): void;
  limits: Record<string, number>;
  queue: {
    writeBuffer(buffer: Buffer, offset: number, data: ArrayBufferView): void;
    submit(commands: unknown[]): void;
  };
  createBuffer(d: unknown): Buffer;
  createTexture(d: unknown): Texture;
  createShaderModule(d: unknown): unknown;
  createComputePipelineAsync(d: unknown): Promise<any>;
  createRenderPipelineAsync(d: unknown): Promise<any>;
  createBindGroup(d: unknown): unknown;
  pushErrorScope(filter: 'validation'): void;
  popErrorScope(): Promise<{ message: string } | null>;
  createCommandEncoder(d?: unknown): any;
};
type Adapter = { requestDevice(): PromiseLike<Device> };
type Platform = { requestAdapter(): PromiseLike<Adapter | null>; getPreferredCanvasFormat(): string };
type CanvasContext = { configure(d: unknown): void; unconfigure(): void; getCurrentTexture(): Texture };
export type Counters = {
  descriptorBytes: number;
  uniformBytes: number;
  staticIndexBytes: number;
  uploadBytes: number;
  bufferWrites: number;
  computeDispatches: number;
  workgroups: number;
  changedPages: number;
  gpuBufferAllocations: number;
  gpuTextureAllocations: number;
  allocatedBufferBytes: number;
  retainedBufferBytes: number;
  drawCalls: number;
  pageDrawCalls: number;
  indexedTriangles: number;
  width: number;
  height: number;
};

// Scene projection, sky, lighting, fog and display conversion match frozen native scene.wgsl.
const sceneShader = `
struct Scene { eye:vec4f, right:vec4f, up:vec4f, forward:vec4f, sun:vec4f, sky:vec4f, params:vec4f }
@group(0) @binding(0) var<uniform> scene:Scene;
fn display_color(linear:vec3f)->vec4f {
 let mapped=max(linear,vec3f(0))/ (vec3f(1)+max(linear,vec3f(0))*0.24);
 let srgb=select(mapped*12.92,1.055*pow(mapped,vec3f(1.0/2.4))-vec3f(0.055),mapped>vec3f(0.0031308));
 return vec4f(mix(mapped,srgb,scene.params.y),1);
}
fn sky_color(direction:vec3f)->vec3f {
 let horizon=scene.sky.rgb*0.65+vec3f(0.22,0.23,0.25); let zenith=scene.sky.rgb*vec3f(0.62,0.76,1);
 let base=mix(horizon,zenith,smoothstep(-0.12,0.85,direction.y)); let alignment=max(dot(direction,scene.sun.xyz),0.0);
 let glow=pow(alignment,12.0)*0.17+pow(alignment,96.0)*0.32; let disk=smoothstep(0.99965,0.99985,alignment);
 return base+vec3f(1,0.79,0.48)*(glow+disk*2.4);
}
struct SkyOut { @builtin(position) clip:vec4f, @location(0) ndc:vec2f }
@vertex fn sky_vs(@builtin(vertex_index) index:u32)->SkyOut {
 let positions=array(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3)); var o:SkyOut; o.clip=vec4f(positions[index],1,1); o.ndc=positions[index]; return o;
}
@fragment fn sky_fs(i:SkyOut)->@location(0) vec4f {
 return display_color(sky_color(normalize(scene.forward.xyz+scene.right.xyz*i.ndc.x*scene.right.w+scene.up.xyz*i.ndc.y*scene.up.w)));
}
struct MeshOut { @builtin(position) clip:vec4f, @location(0) world:vec3f, @location(1) normal:vec3f, @location(2) color:vec3f }
@vertex fn mesh_vs(@location(0) position:vec3f,@location(1) normal:vec3f,@location(2) color:vec3f)->MeshOut {
 let relative=position-scene.eye.xyz; let z=dot(relative,scene.forward.xyz); let near=scene.eye.w; let far=scene.forward.w;
 var o:MeshOut; o.clip=vec4f(dot(relative,scene.right.xyz)/scene.right.w,dot(relative,scene.up.xyz)/scene.up.w,(far*z-near*far)/(far-near),z);
 o.world=position; o.normal=normal; o.color=color; return o;
}
override material_mode:u32 = 0u;
@fragment fn mesh_fs(i:MeshOut)->@location(0) vec4f {
 let delta=i.world-scene.eye.xyz; let distance=length(delta); let view=-delta/max(distance,0.00001);
 let normal=normalize(i.normal); let n=select(-normal,normal,dot(normal,view)>=0.0);
 let diffuse=max(dot(n,scene.sun.xyz),0.0); let hemisphere=n.y*0.5+0.5;
 let ambient=mix(vec3f(0.12,0.105,0.09),vec3f(0.28,0.34,0.43)+scene.sky.rgb*0.18,hemisphere);
 let light=ambient+vec3f(1,0.88,0.70)*diffuse*0.95;
 let half_vector=normalize(scene.sun.xyz+view+vec3f(0.00001));
 let highlight=pow(max(dot(n,half_vector),0.0),48.0)*diffuse*0.12;
 var base=i.color;
 if (material_mode == 1u) { base=mix(vec3f(0.08,0.3,0.48),vec3f(0.92,0.8,0.3),clamp(i.world.y*0.035+0.5,0.0,1.0)); }
 if (material_mode == 2u) { base=vec3f(0.56,0.31,0.19); }
 let lit=base*light+vec3f(1,0.90,0.74)*highlight;
 let fog=1.0-exp(-pow(distance/max(scene.params.x*7.0,0.01),1.35));
 return display_color(mix(lit,sky_color(-view),min(fog,0.96)));
}`;

/** Trusted host only: trustedKernel is the exact fixed native pages.wgsl, never guest source.
 * Pages are a validated, unique-slot, finite, ordered active snapshot (at most 64).
 * The caller owns scheduling, authorization and atomic publication; this is not a guest API. */
export async function createFieldRenderer(
  canvas: HTMLCanvasElement,
  trustedKernel: string,
  testHooks?: MaterialTestHooks,
) {
  const gpu = testHooks?.platform ?? (navigator as unknown as { gpu?: Platform }).gpu;
  if (!gpu) throw Error('WebGPU unavailable');
  const session = await createGpuSession({ gpu });
  const device = session.device;
  let depth: Texture | undefined;
  try {
    const lim = device.limits;
    if (
      lim.maxBufferSize < ATLAS_BYTES ||
      lim.maxStorageBufferBindingSize < ATLAS_BYTES ||
      lim.maxStorageBuffersPerShaderStage < 2 ||
      lim.maxComputeInvocationsPerWorkgroup < 64 ||
      lim.maxComputeWorkgroupSizeX < 64 ||
      lim.maxComputeWorkgroupsPerDimension < 64
    )
      throw Error('WebGPU device limits cannot support the field atlas');
    const candidate = canvas.getContext('webgpu' as '2d') as unknown as CanvasContext | null;
    if (!candidate) throw Error('WebGPU canvas context unavailable');
    const context: CanvasContext = candidate;
    const format = gpu.getPreferredCanvasFormat();
    session.configure(context, () => context.configure({ device, format, alphaMode: 'opaque' }));
    const makeBuffer = (size: number, usage: number) =>
      session.trackBuffer(device.createBuffer({ size, usage }));
    const atlas = makeBuffer(ATLAS_BYTES, 128 | 32);
    const records = makeBuffer(CAPACITY * RECORD_BYTES, 128 | 8);
    const indices = gridIndices(),
      index = makeBuffer(indices.byteLength, 16 | 8);
    const uniform = makeBuffer(112, 64 | 8);
    device.queue.writeBuffer(index, 0, indices);
    const computeModule = device.createShaderModule({ code: trustedKernel });
    const shader = device.createShaderModule({ code: sceneShader });
    const compute = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: computeModule, entryPoint: 'generate' },
    });
    session.assertActive();
    const computeBindings = device.createBindGroup({
      layout: compute.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: records } },
        { binding: 1, resource: { buffer: atlas } },
      ],
    });
    const targets = [{ format }],
      primitive = { topology: 'triangle-list', cullMode: 'none' };
    const sky = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: shader, entryPoint: 'sky_vs' },
      fragment: { module: shader, entryPoint: 'sky_fs', targets },
      primitive,
      depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'always' },
    });
    session.assertActive();
    const work = {
      computeModules: 1,
      sceneModules: 1,
      testModuleFactoryCalls: 0,
      computePipelines: 1,
      skyPipelines: 1,
      meshPipelines: 0,
      meshBindGroups: 0,
      skyBindGroups: 0,
      computeBindGroups: 1,
    };
    async function buildMesh(mode: MaterialMode) {
      session.assertActive();
      const module =
        testHooks?.moduleFactory && mode !== 'natural'
          ? (work.testModuleFactoryCalls++, testHooks.moduleFactory(device, mode, shader))
          : shader;
      work.meshPipelines++;
      const mesh = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: {
          module,
          entryPoint: 'mesh_vs',
          buffers: [
            {
              arrayStride: STRIDE,
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x3' },
                { shaderLocation: 1, offset: 12, format: 'float32x3' },
                { shaderLocation: 2, offset: 24, format: 'float32x3' },
              ],
            },
          ],
        },
        fragment: {
          module,
          entryPoint: 'mesh_fs',
          constants: { material_mode: { natural: 0, survey: 1, clay: 2 }[mode] },
          targets,
        },
        primitive,
        depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
      });
      session.assertActive();
      // Pop immediately before awaiting: concurrent builds must not interleave error scopes.
      device.pushErrorScope('validation');
      let bindings: unknown;
      try {
        work.meshBindGroups++;
        bindings = device.createBindGroup({
          layout: mesh.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer: uniform } }],
        });
      } catch (error) {
        void device.popErrorScope();
        throw error;
      }
      const validation = await device.popErrorScope();
      if (validation) throw Error(`Mesh bind group validation: ${validation.message}`);
      session.assertActive();
      return { mesh, bindings };
    }
    const initialMesh = await buildMesh('natural');
    const materials = new MaterialCache(initialMesh, buildMesh, testHooks?.capacity ?? 3);
    const skyBindings = device.createBindGroup({
      layout: sky.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: uniform } }],
    });
    work.skyBindGroups++;
    const lost = Promise.resolve(device.lost);
    void lost.then(() => {
      materials.close();
      depth?.destroy();
      depth = undefined;
    });
    const resident = new Map<number, Uint8Array>();
    let width = 0,
      height = 0,
      first = true;
    const retained = ATLAS_BYTES + CAPACITY * RECORD_BYTES + indices.byteLength + 112;
    function draw(pages: readonly FieldPage[], camera: Camera, force = false): Counters {
      session.assertActive();
      if (
        pages.length > CAPACITY ||
        new Set(pages.map((p) => p.slot)).size !== pages.length ||
        pages.some(
          (p) => !Number.isInteger(p.slot) || p.slot < 0 || p.slot >= CAPACITY || !(p.cells in ranges),
        )
      )
        throw Error('Invalid page slots or count');
      const rect = canvas.getBoundingClientRect(),
        dpr = globalThis.devicePixelRatio || 1;
      const w = Math.max(1, Math.min(lim.maxTextureDimension2D, Math.round(rect.width * dpr)));
      const h = Math.max(1, Math.min(lim.maxTextureDimension2D, Math.round(rect.height * dpr)));
      let textureAllocs = 0;
      if (!depth || width !== w || height !== h || canvas.width !== w || canvas.height !== h) {
        depth?.destroy();
        depth = undefined;
        canvas.width = w;
        canvas.height = h;
        depth = device.createTexture({ size: [w, h, 1], format: 'depth24plus', usage: 16 });
        width = w;
        height = h;
        textureAllocs = 1;
      }
      const colorView = context.getCurrentTexture().createView();
      const { records: dirty, packed } = changed(pages, resident, force);
      const encoder = device.createCommandEncoder();
      try {
        if (dirty.length) {
          device.queue.writeBuffer(records, 0, packed);
          const pass = encoder.beginComputePass();
          pass.setPipeline(compute);
          pass.setBindGroup(0, computeBindings);
          pass.dispatchWorkgroups(22, dirty.length, 1);
          pass.end();
        }
        device.queue.writeBuffer(uniform, 0, sceneUniform(camera, w / h));
        const pass = encoder.beginRenderPass({
          colorAttachments: [
            { view: colorView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } },
          ],
          depthStencilAttachment: {
            view: depth.createView(),
            depthLoadOp: 'clear',
            depthStoreOp: 'store',
            depthClearValue: 1,
          },
        });
        pass.setPipeline(sky);
        pass.setBindGroup(0, skyBindings);
        pass.draw(3);
        const material = materials.current;
        pass.setPipeline(material.mesh);
        pass.setBindGroup(0, material.bindings);
        pass.setVertexBuffer(0, atlas);
        pass.setIndexBuffer(index, 'uint32');
        let triangles = 0;
        for (const p of pages) {
          const [start, count] = ranges[p.cells];
          pass.drawIndexed(count, 1, start, p.slot * SLOT_VERTICES, 0);
          triangles += count / 3;
        }
        pass.end();
        device.queue.submit([encoder.finish()]);
        for (const row of dirty)
          resident.set(new DataView(row.buffer, row.byteOffset).getUint32(52, true), row);
        const initial = first;
        first = false;
        return {
          descriptorBytes: packed.byteLength,
          uniformBytes: 112,
          staticIndexBytes: initial ? indices.byteLength : 0,
          uploadBytes: packed.byteLength + 112 + (initial ? indices.byteLength : 0),
          bufferWrites: 1 + Number(dirty.length > 0) + Number(initial),
          computeDispatches: Number(dirty.length > 0),
          workgroups: 22 * dirty.length,
          changedPages: dirty.length,
          gpuBufferAllocations: initial ? 4 : 0,
          gpuTextureAllocations: textureAllocs,
          allocatedBufferBytes: initial ? retained : 0,
          retainedBufferBytes: retained,
          drawCalls: pages.length + 1,
          pageDrawCalls: pages.length,
          indexedTriangles: triangles,
          width: w,
          height: h,
        };
      } catch (error) {
        resident.clear();
        throw error;
      }
    }
    return {
      draw,
      lost,
      /** Starts compilation outside draw; rejection retains the previous material. */
      setMaterial(value: Material, signal?: AbortSignal) {
        return materials.select(value, signal);
      },
      cancelMaterial() {
        materials.cancel();
      },
      invalidateMaterials() {
        materials.invalidate();
      },
      materialStats() {
        return { ...materials.stats(), ...work };
      },
      close() {
        materials.close();
        try {
          depth?.destroy();
          depth = undefined;
        } finally {
          session.dispose();
        }
      },
    };
  } catch (error) {
    try {
      depth?.destroy();
      session.dispose();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], 'Renderer startup and cleanup failed');
    }
    throw error;
  }
}
