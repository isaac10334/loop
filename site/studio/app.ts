/** Flagship Loop Capability Studio & Real-Time WebGPU/Semantic Workbench. */
import { defineCapability, type Capability } from "@loop-kit/capabilities";
import {
  createHost,
  type CapabilityHandle,
  type Host,
  type Provider,
  type ProviderRegistration,
  type Scope,
} from "@loop-kit/host";
import { h, type UiEvent, type UiFrame, type UiNode } from "@loop-kit/ui";
import { createDomSurface, type DomSurface } from "@loop-kit/host-browser";

export type ComputeProviderId = "orbital-v1" | "lattice-v2" | "harmonic-v3";

export interface SimPoint {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly alpha: number;
}

export interface SimSegment {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly alpha: number;
}

export interface SimFrameData {
  readonly providerId: ComputeProviderId;
  readonly points: readonly SimPoint[];
  readonly segments: readonly SimSegment[];
  readonly accentCss: string;
  readonly accentRgb: readonly [number, number, number];
}

export interface ComputeService {
  readonly id: ComputeProviderId;
  readonly label: string;
  step(tick: number, timeSec: number): SimFrameData;
}

export interface ReadoutSnapshot {
  readonly activeProvider: ComputeProviderId;
  readonly rendererMode: string;
  readonly tickCount: number;
  readonly swapLatencyMs: number;
  readonly grantStatus: string;
}

export interface ReadoutService {
  format(snapshot: ReadoutSnapshot): string;
}

export interface CheckpointRecord {
  readonly id: string;
  readonly tickCount: number;
  readonly providerId: ComputeProviderId;
  readonly savedAtIso: string;
}

export interface CheckpointService {
  save(tickCount: number, providerId: ComputeProviderId): CheckpointRecord;
  latest(): CheckpointRecord | undefined;
}

export interface StudioHandle {
  dispose(): Promise<void>;
}

const computeCapability: Capability<ComputeService> = defineCapability<ComputeService>({
  id: "loop:sim/compute",
  version: "0.1.0",
});

const readoutCapability: Capability<ReadoutService> = defineCapability<ReadoutService>({
  id: "loop:telemetry/readout",
  version: "0.1.0",
});

const checkpointCapability: Capability<CheckpointService> = defineCapability<CheckpointService>({
  id: "loop:storage/checkpoint",
  version: "0.1.0",
});

function createOrbitalProvider(): Provider<ComputeService> {
  return {
    create(): ComputeService {
      return {
        id: "orbital-v1",
        label: "Orbital",
        step(_tick, timeSec): SimFrameData {
          const points: SimPoint[] = [{ x: 0, y: 0, r: 7, alpha: 1 }];
          const segments: SimSegment[] = [];
          const rings = [0.24, 0.48, 0.74];
          const counts = [10, 16, 22];
          for (let ringIdx = 0; ringIdx < rings.length; ringIdx++) {
            const radius = rings[ringIdx]!;
            const count = counts[ringIdx]!;
            const speed = 0.75 / Math.pow(radius + 0.15, 1.15);
            let prevX = 0;
            let prevY = 0;
            let firstX = 0;
            let firstY = 0;
            for (let i = 0; i < count; i++) {
              const angle = (i / count) * Math.PI * 2 + timeSec * speed * (ringIdx % 2 === 0 ? 1 : -0.8);
              const wobble = 1 + 0.05 * Math.sin(timeSec * 2.1 + i * 0.9);
              const x = Math.cos(angle) * radius * wobble;
              const y = Math.sin(angle) * radius * wobble * 0.86;
              points.push({ x, y, r: 2.8 + (2 - ringIdx) * 0.7, alpha: 0.9 });
              if (i === 0) {
                firstX = x;
                firstY = y;
              } else {
                segments.push({ x1: prevX, y1: prevY, x2: x, y2: y, alpha: 0.38 });
              }
              if (i % 3 === 0) {
                segments.push({ x1: 0, y1: 0, x2: x, y2: y, alpha: 0.18 });
              }
              prevX = x;
              prevY = y;
            }
            segments.push({ x1: prevX, y1: prevY, x2: firstX, y2: firstY, alpha: 0.38 });
          }
          return {
            providerId: "orbital-v1",
            points,
            segments,
            accentCss: "#7cc4ff",
            accentRgb: [0.486, 0.769, 1.0],
          };
        },
      };
    },
  };
}

function createLatticeProvider(): Provider<ComputeService> {
  return {
    create(): ComputeService {
      return {
        id: "lattice-v2",
        label: "Lattice",
        step(_tick, timeSec): SimFrameData {
          const cols = 7;
          const rows = 7;
          const grid: SimPoint[][] = [];
          const points: SimPoint[] = [];
          const segments: SimSegment[] = [];
          for (let r = 0; r < rows; r++) {
            const row: SimPoint[] = [];
            for (let c = 0; c < cols; c++) {
              const nx = (c / (cols - 1)) * 1.44 - 0.72;
              const ny = (r / (rows - 1)) * 1.44 - 0.72;
              const dist = Math.hypot(nx, ny);
              const wave = Math.sin(dist * 7.5 - timeSec * 3.1) * 0.065;
              const shear = Math.cos(nx * 4.0 + timeSec * 1.6) * 0.03;
              const x = nx + (nx / (dist + 0.35)) * wave + shear;
              const y = ny + (ny / (dist + 0.35)) * wave - shear * 0.5;
              const pt: SimPoint = {
                x,
                y,
                r: 3.1 + Math.max(0, wave * 24),
                alpha: 0.78 + 0.22 * Math.cos(dist * 5 - timeSec * 2),
              };
              row.push(pt);
              points.push(pt);
            }
            grid.push(row);
          }
          for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
              const cur = grid[r]![c]!;
              if (c + 1 < cols) {
                const right = grid[r]![c + 1]!;
                segments.push({ x1: cur.x, y1: cur.y, x2: right.x, y2: right.y, alpha: 0.42 });
              }
              if (r + 1 < rows) {
                const down = grid[r + 1]![c]!;
                segments.push({ x1: cur.x, y1: cur.y, x2: down.x, y2: down.y, alpha: 0.42 });
              }
            }
          }
          return {
            providerId: "lattice-v2",
            points,
            segments,
            accentCss: "#5eead4",
            accentRgb: [0.369, 0.918, 0.831],
          };
        },
      };
    },
  };
}

function createHarmonicProvider(): Provider<ComputeService> {
  return {
    create(): ComputeService {
      return {
        id: "harmonic-v3",
        label: "Harmonic",
        step(_tick, timeSec): SimFrameData {
          const count = 64;
          const points: SimPoint[] = [];
          const segments: SimSegment[] = [];
          for (let i = 0; i < count; i++) {
            const t = (i / count) * Math.PI * 2;
            const env = 0.68 + 0.14 * Math.sin(t * 3 + timeSec * 1.8);
            const x = Math.sin(t * 3 + timeSec * 1.35) * env;
            const y = Math.sin(t * 4 - timeSec * 0.95) * env * 0.92;
            points.push({
              x,
              y,
              r: 2.6 + 1.6 * (0.5 + 0.5 * Math.sin(t * 5 + timeSec * 3)),
              alpha: 0.88,
            });
          }
          for (let i = 0; i < count; i++) {
            const a = points[i]!;
            const b = points[(i + 1) % count]!;
            segments.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, alpha: 0.55 });
            if (i % 4 === 0) {
              const opp = points[(i + count / 2) % count]!;
              segments.push({ x1: a.x, y1: a.y, x2: opp.x, y2: opp.y, alpha: 0.16 });
            }
          }
          return {
            providerId: "harmonic-v3",
            points,
            segments,
            accentCss: "#c084fc",
            accentRgb: [0.753, 0.518, 0.988],
          };
        },
      };
    },
  };
}

interface CanvasRenderer {
  readonly modeLabel: string;
  readonly isWebGpu: boolean;
  draw(frame: SimFrameData, revoked: boolean): void;
  dispose(): void;
}

const WGSL_SHADER = /* wgsl */ `
struct VertexIn {
  @location(0) pos: vec2<f32>,
  @location(1) color: vec4<f32>,
};
struct VertexOut {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
};
@vertex
fn vs_main(in: VertexIn) -> VertexOut {
  var out: VertexOut;
  out.position = vec4<f32>(in.pos, 0.0, 1.0);
  out.color = in.color;
  return out;
}
@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  return in.color;
}
`;

interface GpuLikeDevice {
  createShaderModule(desc: { code: string }): unknown;
  createRenderPipeline(desc: unknown): unknown;
  createBuffer(desc: { size: number; usage: number }): { destroy(): void };
  queue: {
    writeBuffer(buffer: unknown, offset: number, data: BufferSource): void;
    submit(commands: unknown[]): void;
  };
  createCommandEncoder(): {
    beginRenderPass(desc: unknown): {
      setPipeline(pipeline: unknown): void;
      setVertexBuffer(slot: number, buffer: unknown): void;
      draw(vertexCount: number): void;
      end(): void;
    };
    finish(): unknown;
  };
  destroy?(): void;
}

async function createWebGpuRenderer(canvas: HTMLCanvasElement): Promise<CanvasRenderer | null> {
  const nav = globalThis.navigator as Navigator & {
    gpu?: {
      requestAdapter(): Promise<{ requestDevice(): Promise<GpuLikeDevice> } | null>;
      getPreferredCanvasFormat(): string;
    };
  };
  if (!nav?.gpu) return null;
  try {
    const adapter = await nav.gpu.requestAdapter();
    if (!adapter) return null;
    const device = await adapter.requestDevice();
    const ctx = canvas.getContext("webgpu") as {
      configure(desc: unknown): void;
      getCurrentTexture(): { createView(): unknown };
    } | null;
    if (!ctx) return null;
    const format = nav.gpu.getPreferredCanvasFormat();
    ctx.configure({ device, format, alphaMode: "premultiplied" });

    const module = device.createShaderModule({ code: WGSL_SHADER });
    const vertexBuffers = [
      {
        arrayStride: 24,
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x2" },
          { shaderLocation: 1, offset: 8, format: "float32x4" },
        ],
      },
    ];
    const linePipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: { module, entryPoint: "vs_main", buffers: vertexBuffers },
      fragment: {
        module,
        entryPoint: "fs_main",
        targets: [{ format }],
      },
      primitive: { topology: "line-list" },
    });
    const triPipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: { module, entryPoint: "vs_main", buffers: vertexBuffers },
      fragment: {
        module,
        entryPoint: "fs_main",
        targets: [{ format }],
      },
      primitive: { topology: "triangle-list" },
    });

    const maxLineFloats = 4096 * 6;
    const maxTriFloats = 4096 * 6;
    const GPUBufferUsageVertex = 0x0020;
    const GPUBufferUsageCopyDst = 0x0008;
    const lineBuffer = device.createBuffer({
      size: maxLineFloats * 4,
      usage: GPUBufferUsageVertex | GPUBufferUsageCopyDst,
    });
    const triBuffer = device.createBuffer({
      size: maxTriFloats * 4,
      usage: GPUBufferUsageVertex | GPUBufferUsageCopyDst,
    });
    const lineData = new Float32Array(maxLineFloats);
    const triData = new Float32Array(maxTriFloats);

    return {
      modeLabel: "Renderer: WebGPU",
      isWebGpu: true,
      draw(frame: SimFrameData, revoked: boolean) {
        const [cr, cg, cb] = revoked ? [0.95, 0.35, 0.35] : frame.accentRgb;
        let li = 0;
        for (const seg of frame.segments) {
          if (li + 12 > maxLineFloats) break;
          const a = revoked ? seg.alpha * 0.35 : seg.alpha;
          lineData[li++] = seg.x1;
          lineData[li++] = seg.y1;
          lineData[li++] = cr;
          lineData[li++] = cg;
          lineData[li++] = cb;
          lineData[li++] = a;
          lineData[li++] = seg.x2;
          lineData[li++] = seg.y2;
          lineData[li++] = cr;
          lineData[li++] = cg;
          lineData[li++] = cb;
          lineData[li++] = a;
        }
        let ti = 0;
        const aspect = canvas.width > 0 ? canvas.height / canvas.width : 1;
        for (const pt of frame.points) {
          if (ti + 36 > maxTriFloats) break;
          const rx = (pt.r / Math.max(180, canvas.width * 0.5)) * aspect;
          const ry = pt.r / Math.max(180, canvas.height * 0.5);
          const a = revoked ? pt.alpha * 0.45 : pt.alpha;
          const x0 = pt.x - rx;
          const x1 = pt.x + rx;
          const y0 = pt.y - ry;
          const y1 = pt.y + ry;
          const verts = [
            x0, y0, x1, y0, x1, y1,
            x0, y0, x1, y1, x0, y1,
          ];
          for (let v = 0; v < 6; v++) {
            triData[ti++] = verts[v * 2]!;
            triData[ti++] = verts[v * 2 + 1]!;
            triData[ti++] = cr;
            triData[ti++] = cg;
            triData[ti++] = cb;
            triData[ti++] = a;
          }
        }
        if (li > 0) device.queue.writeBuffer(lineBuffer, 0, lineData.subarray(0, li));
        if (ti > 0) device.queue.writeBuffer(triBuffer, 0, triData.subarray(0, ti));

        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: ctx.getCurrentTexture().createView(),
              clearValue: { r: 0.043, g: 0.067, b: 0.102, a: 1.0 },
              loadOp: "clear",
              storeOp: "store",
            },
          ],
        });
        if (li > 0) {
          pass.setPipeline(linePipeline);
          pass.setVertexBuffer(0, lineBuffer);
          pass.draw(li / 6);
        }
        if (ti > 0) {
          pass.setPipeline(triPipeline);
          pass.setVertexBuffer(0, triBuffer);
          pass.draw(ti / 6);
        }
        pass.end();
        device.queue.submit([encoder.finish()]);
      },
      dispose() {
        lineBuffer.destroy();
        triBuffer.destroy();
        device.destroy?.();
      },
    };
  } catch {
    return null;
  }
}

function createCanvas2dRenderer(canvas: HTMLCanvasElement): CanvasRenderer {
  const ctx = canvas.getContext("2d");
  return {
    modeLabel: "Renderer: Canvas2D (WebGPU unavailable)",
    isWebGpu: false,
    draw(frame: SimFrameData, revoked: boolean) {
      if (!ctx) return;
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      ctx.fillStyle = "#0b111a";
      ctx.fillRect(0, 0, w, h);

      // Subtle reference grid
      ctx.strokeStyle = "rgba(148, 173, 204, 0.08)";
      ctx.lineWidth = 1;
      const step = 36;
      ctx.beginPath();
      for (let x = (w / 2) % step; x < w; x += step) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
      }
      for (let y = (h / 2) % step; y < h; y += step) {
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
      }
      ctx.stroke();

      const cx = w / 2;
      const cy = h / 2;
      const scale = Math.min(w, h) * 0.44;
      const strokeBase = revoked ? "248, 113, 113" : `${Math.round(frame.accentRgb[0] * 255)}, ${Math.round(frame.accentRgb[1] * 255)}, ${Math.round(frame.accentRgb[2] * 255)}`;

      ctx.lineWidth = 1.25;
      for (const seg of frame.segments) {
        ctx.strokeStyle = `rgba(${strokeBase}, ${revoked ? seg.alpha * 0.35 : seg.alpha})`;
        ctx.beginPath();
        ctx.moveTo(cx + seg.x1 * scale, cy - seg.y1 * scale);
        ctx.lineTo(cx + seg.x2 * scale, cy - seg.y2 * scale);
        ctx.stroke();
      }

      for (const pt of frame.points) {
        ctx.fillStyle = `rgba(${strokeBase}, ${revoked ? pt.alpha * 0.45 : pt.alpha})`;
        ctx.beginPath();
        ctx.arc(cx + pt.x * scale, cy - pt.y * scale, pt.r, 0, Math.PI * 2);
        ctx.fill();
      }
    },
    dispose() {
      // No GPU resources to free.
    },
  };
}

const STUDIO_STYLE_ID = "loop-capability-studio-styles";

function ensureStudioStyles(doc: Document): void {
  if (doc.getElementById(STUDIO_STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = STUDIO_STYLE_ID;
  style.textContent = `
.loop-studio {
  --studio-bg: #0f1722;
  --studio-panel: #131d2b;
  --studio-field: #0b111a;
  --studio-border: #2c3d52;
  --studio-fg: #edf3fa;
  --studio-muted: #93a6bc;
  --studio-accent: #7cc4ff;
  --studio-danger: #f87171;
  display: grid;
  grid-template-columns: minmax(280px, 1.35fr) minmax(280px, 1fr);
  gap: 18px;
  padding: 18px;
  border: 1px solid var(--studio-border);
  border-radius: 8px;
  background: var(--studio-bg);
  color: var(--studio-fg);
  font-family: 'Loop Sans', system-ui, -apple-system, sans-serif;
  box-sizing: border-box;
}
@media (max-width: 860px) {
  .loop-studio { grid-template-columns: 1fr; }
}
.loop-studio__viewport {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--studio-field);
  border: 1px solid var(--studio-border);
  border-radius: 6px;
  padding: 12px;
}
.loop-studio__canvas {
  width: 100%;
  height: 360px;
  display: block;
  border-radius: 4px;
  background: #0b111a;
}
.loop-studio__hud {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--studio-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.loop-studio__controls {
  display: flex;
  flex-direction: column;
  gap: 12px;
  background: var(--studio-panel);
  border: 1px solid var(--studio-border);
  border-radius: 6px;
  padding: 14px;
}
.loop-studio [data-layout="column"] {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.loop-studio [data-layout="row"] {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.loop-studio [data-loop-key^="studio-section-"] {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--studio-muted);
  margin-top: 4px;
}
.loop-studio output {
  display: inline-block;
  padding: 4px 8px;
  border-radius: 4px;
  background: var(--studio-field);
  border: 1px solid var(--studio-border);
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--studio-fg);
}
.loop-studio [data-loop-key="studio-denial"] {
  color: #fca5a5;
  border-color: rgba(248, 113, 113, 0.45);
}
.loop-studio button {
  cursor: pointer;
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  padding: 8px 12px;
  border-radius: 4px;
  border: 1px solid var(--studio-border);
  background: #1b2a3d;
  color: var(--studio-fg);
  transition: background 120ms ease, border-color 120ms ease;
}
.loop-studio button:hover:not(:disabled) {
  background: #243852;
  border-color: var(--studio-accent);
}
.loop-studio button:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.loop-studio button[data-loop-key="btn-restore"] {
  background: #1a3a35;
  border-color: #2dd4bf;
}
.loop-studio button[data-loop-key="btn-revoke"] {
  background: #3b1c24;
  border-color: #f87171;
}
.loop-studio button:focus-visible {
  outline: 2px solid var(--studio-accent);
  outline-offset: 2px;
}
`;
  doc.head?.append(style);
}

export async function mountCapabilityStudio(container: HTMLElement): Promise<StudioHandle> {
  const doc = container.ownerDocument;
  const view = doc.defaultView;
  if (!view) throw new Error("Studio container has no browsing context");
  ensureStudioStyles(doc);

  const rootEl = doc.createElement("section");
  rootEl.className = "loop-studio";
  rootEl.setAttribute("aria-label", "Loop Capability Studio");

  const viewportEl = doc.createElement("div");
  viewportEl.className = "loop-studio__viewport";

  const canvas = doc.createElement("canvas");
  canvas.className = "loop-studio__canvas";
  canvas.width = 640;
  canvas.height = 360;
  canvas.setAttribute("aria-label", "Real-time capability simulation canvas");

  const hudEl = doc.createElement("div");
  hudEl.className = "loop-studio__hud";
  const hudRendererEl = doc.createElement("span");
  const hudProviderEl = doc.createElement("span");
  const hudStatusEl = doc.createElement("span");
  hudEl.append(hudRendererEl, hudProviderEl, hudStatusEl);
  viewportEl.append(canvas, hudEl);

  const controlsEl = doc.createElement("div");
  controlsEl.className = "loop-studio__controls";
  rootEl.append(viewportEl, controlsEl);
  container.replaceChildren(rootEl);

  // 1. Real @loop-kit/host setup
  const host: Host = createHost();
  const registrations: ProviderRegistration[] = [
    host.provide(computeCapability, createOrbitalProvider(), {
      serviceId: "orbital-v1",
      name: "Orbital v1",
      description: "Keplerian multi-ring orbital mechanics",
    }),
    host.provide(computeCapability, createLatticeProvider(), {
      serviceId: "lattice-v2",
      name: "Lattice v2",
      description: "Spring-coupled crystalline wave lattice",
    }),
    host.provide(computeCapability, createHarmonicProvider(), {
      serviceId: "harmonic-v3",
      name: "Harmonic v3",
      description: "Coupled Lissajous harmonic interference field",
    }),
    host.provide(readoutCapability, {
      create(): ReadoutService {
        return {
          format(s) {
            return `${s.activeProvider} · ${s.rendererMode} · ticks=${s.tickCount} · swap=${s.swapLatencyMs.toFixed(2)}ms · grants=${s.grantStatus}`;
          },
        };
      },
    }),
    host.provide(checkpointCapability, {
      create(): CheckpointService {
        let last: CheckpointRecord | undefined;
        let seq = 0;
        return {
          save(tickCount, providerId) {
            last = {
              id: `ckpt-${++seq}`,
              tickCount,
              providerId,
              savedAtIso: new Date().toISOString(),
            };
            return last;
          },
          latest() {
            return last;
          },
        };
      },
    }),
  ];

  const studioScope: Scope = host.scope({ name: "capability-studio" });
  let computeScope: Scope = studioScope.scope({ name: "guest-compute" });
  let telemetryScope: Scope = studioScope.scope({ name: "guest-telemetry" });
  let checkpointScope: Scope = studioScope.scope({ name: "guest-checkpoint" });

  let activeProvider: ComputeProviderId = "orbital-v1";
  let computeHandle: CapabilityHandle<ComputeService> | undefined = await computeScope.acquire(
    computeCapability,
    { serviceId: activeProvider },
  );
  let readoutHandle: CapabilityHandle<ReadoutService> | undefined = await telemetryScope.acquire(readoutCapability);
  let checkpointHandle: CapabilityHandle<CheckpointService> | undefined = await checkpointScope.acquire(
    checkpointCapability,
  );

  // 2. Reduced motion & renderer initialization
  const motionQuery = typeof view.matchMedia === "function"
    ? view.matchMedia("(prefers-reduced-motion: reduce)")
    : undefined;
  let reducedMotion = !!motionQuery?.matches;
  let paused = reducedMotion;

  let renderer: CanvasRenderer = createCanvas2dRenderer(canvas);
  let rendererMode = "Renderer: Canvas2D (probing WebGPU)";
  let tickCount = 0;
  let simTimeSec = 0;
  let swapLatencyMs = 0;
  let grantStatus: "full" | "attenuated" | "revoked" = "full";
  let denialMessage = "none";
  let checkpointNote = "No checkpoint saved";
  let lastFrameData: SimFrameData = computeHandle.value.step(tickCount, simTimeSec);

  // 3. Semantic Loop UI surface
  const surfaceController = new AbortController();
  const surface: DomSurface = createDomSurface({
    root: controlsEl,
    signal: surfaceController.signal,
  });
  const liveReadout = surface.createLiveReadout({
    maxHz: 60,
    reducedMotionMaxHz: 4,
    live: "off",
    signal: surfaceController.signal,
  });

  let frameRevision = 0;
  let disposed = false;
  let rafId: number | undefined;

  const syncDomAttributes = () => {
    const statusText = grantStatus === "revoked"
      ? "revoked"
      : grantStatus === "attenuated"
        ? "attenuated (read-only)"
        : paused
          ? "paused"
          : "running";

    rootEl.setAttribute("data-studio-status", statusText);
    rootEl.setAttribute("data-studio-provider", activeProvider);
    rootEl.setAttribute("data-studio-denial", denialMessage);

    hudRendererEl.textContent = rendererMode;
    hudProviderEl.textContent = `Provider: ${activeProvider}`;
    hudStatusEl.textContent = `Status: ${statusText}`;
  };

  const renderSurfaceFrame = () => {
    if (disposed) return;
    syncDomAttributes();
    const isRevoked = grantStatus === "revoked";
    const statusLabel = isRevoked
      ? "Status: revoked"
      : grantStatus === "attenuated"
        ? "Status: attenuated (read-only)"
        : paused
          ? "Status: paused"
          : "Status: running";

    const tree: UiNode = h(
      "column",
      { key: "studio-root", label: "Capability Studio Controls" },
      h("text", { key: "studio-section-telemetry", text: "Live Telemetry" }),
      h(
        "row",
        { key: "telemetry-row-1" },
        h("metric", { key: "studio-provider", label: "Active provider", text: `Provider: ${activeProvider}` }),
        h("metric", { key: "studio-renderer", label: "Renderer mode", text: rendererMode }),
        h("metric", { key: "studio-ticks", label: "Tick count", text: `Ticks: ${tickCount}` }),
      ),
      h(
        "row",
        { key: "telemetry-row-2" },
        h("metric", {
          key: "studio-latency",
          label: "Swap latency",
          text: `Swap: ${swapLatencyMs.toFixed(2)} ms`,
        }),
        h("metric", { key: "studio-grants", label: "Grant status", text: `Grants: ${grantStatus}` }),
        h("metric", { key: "studio-status", label: "Studio status", text: statusLabel }),
      ),
      h("metric", {
        key: "studio-denial",
        label: "Capability denial",
        text: `Denial: ${denialMessage}`,
        tone: denialMessage === "none" ? "muted" : "danger",
      }),
      h("text", { key: "studio-section-providers", text: "Hot-Swap Compute Provider" }),
      h(
        "row",
        { key: "provider-buttons" },
        h("button", {
          key: "btn-orbital",
          label: "Hot-swap Orbital",
          text: "Hot-swap Orbital",
          disabled: isRevoked || activeProvider === "orbital-v1",
        }),
        h("button", {
          key: "btn-lattice",
          label: "Hot-swap Lattice",
          text: "Hot-swap Lattice",
          disabled: isRevoked || activeProvider === "lattice-v2",
        }),
        h("button", {
          key: "btn-harmonic",
          label: "Hot-swap Harmonic",
          text: "Hot-swap Harmonic",
          disabled: isRevoked || activeProvider === "harmonic-v3",
        }),
      ),
      h("text", { key: "studio-section-grants", text: "Capability Authority & Grants" }),
      h(
        "row",
        { key: "grant-buttons" },
        h("button", {
          key: "btn-attenuate",
          label: "Attenuate Read-Only",
          text: "Attenuate Read-Only",
          disabled: grantStatus !== "full",
        }),
        h("button", {
          key: "btn-revoke",
          label: "Revoke Compute",
          text: "Revoke Compute",
          disabled: isRevoked,
          tone: "danger",
        }),
        h("button", {
          key: "btn-restore",
          label: "Restore Grants",
          text: "Restore Grants",
          disabled: grantStatus === "full",
          tone: "accent",
        }),
        h("button", {
          key: "btn-checkpoint",
          label: "Save Checkpoint",
          text: "Save Checkpoint",
        }),
      ),
      h("text", { key: "studio-section-sim", text: "Simulation Transport" }),
      h(
        "row",
        { key: "transport-buttons" },
        h("button", {
          key: "btn-step",
          label: "Step Simulation",
          text: "Step Simulation",
          disabled: isRevoked,
        }),
        h("button", {
          key: "btn-toggle-pause",
          label: paused ? "Resume Simulation" : "Pause Simulation",
          text: paused ? "Resume Simulation" : "Pause Simulation",
          disabled: isRevoked,
        }),
      ),
      h("text", {
        key: "studio-checkpoint-note",
        text: checkpointNote,
        tone: "muted",
      }),
    );

    const frame: UiFrame = {
      revision: frameRevision++,
      root: tree,
    };
    surface.render(frame);
  };

  const stepSimulation = (dt: number) => {
    if (disposed || !computeHandle) return;
    try {
      // Accessing .value on a revoked @loop-kit/host CapabilityHandle throws synchronously.
      const compute = computeHandle.value;
      tickCount += 1;
      simTimeSec += dt;
      lastFrameData = compute.step(tickCount, simTimeSec);
      renderer.draw(lastFrameData, false);
      liveReadout.update({ key: "studio-ticks", text: `Ticks: ${tickCount}` });
      if (readoutHandle && !telemetryScope.signal.aborted) {
        const formatted = readoutHandle.value.format({
          activeProvider,
          rendererMode,
          tickCount,
          swapLatencyMs,
          grantStatus,
        });
        hudStatusEl.textContent = formatted;
      }
    } catch {
      grantStatus = "revoked";
      denialMessage = "E_CAPABILITY_DENIED (scope revoked)";
      paused = true;
      renderer.draw(lastFrameData, true);
      renderSurfaceFrame();
    }
  };

  const swapComputeProvider = async (nextId: ComputeProviderId) => {
    if (computeScope.signal.aborted) {
      denialMessage = "E_CAPABILITY_DENIED (scope revoked)";
      renderSurfaceFrame();
      return;
    }
    const start = view.performance?.now ? view.performance.now() : Date.now();
    const prevHandle = computeHandle;
    try {
      const nextHandle = await computeScope.acquire(computeCapability, { serviceId: nextId });
      computeHandle = nextHandle;
      activeProvider = nextId;
      if (prevHandle) await prevHandle.release();
      const end = view.performance?.now ? view.performance.now() : Date.now();
      swapLatencyMs = Math.max(0.01, end - start);
      denialMessage = "none";
      lastFrameData = computeHandle.value.step(tickCount, simTimeSec);
      renderer.draw(lastFrameData, false);
    } catch (err) {
      denialMessage = err instanceof Error ? `E_CAPABILITY_DENIED: ${err.message}` : "E_CAPABILITY_DENIED";
    }
    renderSurfaceFrame();
  };

  const handleAttenuate = async () => {
    await checkpointScope.revoke("Attenuated to read-only");
    checkpointHandle = undefined;
    grantStatus = "attenuated";
    denialMessage = "none";
    renderSurfaceFrame();
  };

  const handleRevokeCompute = async () => {
    await computeScope.revoke("E_CAPABILITY_DENIED (scope revoked)");
    grantStatus = "revoked";
    denialMessage = "E_CAPABILITY_DENIED (scope revoked)";
    paused = true;
    renderer.draw(lastFrameData, true);
    renderSurfaceFrame();
  };

  const handleRestoreGrants = async () => {
    if (computeScope.signal.aborted) {
      computeScope = studioScope.scope({ name: "guest-compute" });
    }
    if (checkpointScope.signal.aborted) {
      checkpointScope = studioScope.scope({ name: "guest-checkpoint" });
    }
    if (telemetryScope.signal.aborted) {
      telemetryScope = studioScope.scope({ name: "guest-telemetry" });
    }
    computeHandle = await computeScope.acquire(computeCapability, { serviceId: activeProvider });
    checkpointHandle = await checkpointScope.acquire(checkpointCapability);
    readoutHandle = await telemetryScope.acquire(readoutCapability);
    grantStatus = "full";
    denialMessage = "none";
    paused = reducedMotion;
    lastFrameData = computeHandle.value.step(tickCount, simTimeSec);
    renderer.draw(lastFrameData, false);
    renderSurfaceFrame();
    scheduleLoop();
  };

  const handleSaveCheckpoint = async () => {
    try {
      const lease = await checkpointScope.acquire(checkpointCapability);
      try {
        const record = lease.value.save(tickCount, activeProvider);
        checkpointNote = `Checkpoint ${record.id}: tick=${record.tickCount}, provider=${record.providerId}`;
        denialMessage = "none";
      } finally {
        await lease.release();
      }
    } catch {
      denialMessage = "E_CAPABILITY_DENIED: loop:storage/checkpoint@0.1.0 (read-only)";
    }
    renderSurfaceFrame();
  };

  const handleEvent = async (event: UiEvent) => {
    if (event.type !== "activate") return;
    switch (event.key) {
      case "btn-orbital":
        await swapComputeProvider("orbital-v1");
        break;
      case "btn-lattice":
        await swapComputeProvider("lattice-v2");
        break;
      case "btn-harmonic":
        await swapComputeProvider("harmonic-v3");
        break;
      case "btn-attenuate":
        await handleAttenuate();
        break;
      case "btn-revoke":
        await handleRevokeCompute();
        break;
      case "btn-restore":
        await handleRestoreGrants();
        break;
      case "btn-checkpoint":
        await handleSaveCheckpoint();
        break;
      case "btn-step":
        stepSimulation(1 / 60);
        break;
      case "btn-toggle-pause":
        paused = !paused;
        renderSurfaceFrame();
        if (!paused) scheduleLoop();
        break;
    }
  };

  // Initial render
  renderer.draw(lastFrameData, false);
  renderSurfaceFrame();

  // Probe WebGPU asynchronously without blocking initial mount
  void createWebGpuRenderer(canvas).then((gpuRenderer) => {
    if (disposed) {
      gpuRenderer?.dispose();
      return;
    }
    if (gpuRenderer) {
      renderer.dispose();
      renderer = gpuRenderer;
      rendererMode = gpuRenderer.modeLabel;
    } else {
      rendererMode = "Renderer: Canvas2D (WebGPU unavailable)";
    }
    renderer.draw(lastFrameData, grantStatus === "revoked");
    renderSurfaceFrame();
  });

  // Animation loop
  let lastTs = view.performance?.now ? view.performance.now() : Date.now();
  const isComputeRevoked = () => grantStatus === "revoked";
  const scheduleLoop = () => {
    if (disposed || paused || isComputeRevoked() || rafId !== undefined) return;
    const tick = (now: number) => {
      rafId = undefined;
      if (disposed || paused || isComputeRevoked()) return;
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;
      stepSimulation(dt);
      if (!paused && !isComputeRevoked()) {
        rafId = view.requestAnimationFrame(tick);
      }
    };
    lastTs = view.performance?.now ? view.performance.now() : Date.now();
    rafId = view.requestAnimationFrame(tick);
  };

  const onMotionChange = (e: MediaQueryListEvent) => {
    reducedMotion = !!e.matches;
    if (reducedMotion) {
      paused = true;
      if (rafId !== undefined) {
        view.cancelAnimationFrame(rafId);
        rafId = undefined;
      }
      renderSurfaceFrame();
    }
  };
  motionQuery?.addEventListener?.("change", onMotionChange);

  if (!paused) {
    scheduleLoop();
  }

  // Event loop for semantic DomSurface
  void (async () => {
    while (!disposed) {
      const event = await surface.nextEvent();
      if (!event || disposed) break;
      await handleEvent(event);
    }
  })();

  return {
    async dispose() {
      if (disposed) return;
      disposed = true;
      if (rafId !== undefined) {
        view.cancelAnimationFrame(rafId);
        rafId = undefined;
      }
      motionQuery?.removeEventListener?.("change", onMotionChange);
      surfaceController.abort();
      liveReadout.dispose();
      surface.dispose();
      renderer.dispose();
      for (const reg of registrations) {
        await reg.unregister().catch(() => {});
      }
      await host.dispose().catch(() => {});
    },
  };
}

if (typeof document !== "undefined") {
  const autoMount = () => {
    const root = document.getElementById("loop-studio-root");
    if (root) {
      void mountCapabilityStudio(root);
    }
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", autoMount, { once: true });
  } else {
    autoMount();
  }
}
