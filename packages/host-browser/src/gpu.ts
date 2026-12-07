/** Injected WebGPU lifetime; importing this module never reads browser globals. */

/** Minimal resource interfaces needed for deterministic cleanup. */
export interface GpuBufferResource { destroy(): void }
export interface GpuTextureResource { destroy(): void }
export interface GpuQuerySetResource { destroy(): void }
export interface GpuDeviceResource {
  destroy(): void;
  readonly lost: PromiseLike<{ readonly message?: string }>;
}
export interface GpuCanvasResource { unconfigure(): void }
export interface GpuAdapterResource<D extends GpuDeviceResource> {
  /** Missing feature information means no optional features are negotiated. */
  readonly features?: { has(feature: string): boolean };
  requestDevice(descriptor?: { readonly requiredFeatures?: Iterable<string> }): PromiseLike<D>;
}
export interface GpuPlatform<A> { requestAdapter(): PromiseLike<A | null> }

/** Options for acquiring a trusted browser GPU session. */
export interface GpuSessionOptions<A> {
  readonly gpu?: GpuPlatform<A> | null;
  readonly signal?: AbortSignal;
  readonly onLost?: (info: { readonly message?: string }) => void;
  /** Only features advertised by the adapter are requested; duplicates are ignored. */
  readonly optionalFeatures?: readonly string[];
}

/** One independently owned device, adopted resources and canvas configuration. Extracted
 * values are not revoked; callers must check active after their own asynchronous work. */
export interface GpuSession<A, D extends GpuDeviceResource> {
  readonly adapter: A;
  readonly device: D;
  /** Immutable subset of requested optional features enabled during session acquisition. */
  readonly enabledFeatures: readonly string[];
  readonly active: boolean;
  assertActive(): void;
  /** Adopt a buffer exactly once by identity. A closed session destroys new adoptions and throws. */
  trackBuffer<B extends GpuBufferResource>(buffer: B): B;
  /** Adopt a texture with the same ownership rules as trackBuffer. */
  trackTexture<T extends GpuTextureResource>(texture: T): T;
  /** Adopt a query set with the same ownership rules as trackBuffer. */
  trackQuerySet<Q extends GpuQuerySetResource>(querySet: Q): Q;
  /** Register before configure, so even a throwing configure is unwound. Exclusive context ownership is required. */
  configure(context: GpuCanvasResource, configure: () => void): void;
  /** Idempotent synchronous cleanup; attempts all resources even when one throws. */
  dispose(): void;
}

/** Acquire an owned device from an injected platform. Cancellation rejects promptly;
 * a device arriving after cancellation is destroyed. Device loss disposes the session.
 * Pending platform promises cannot be forcibly terminated. */
export function createGpuSession<A extends GpuAdapterResource<GpuDeviceResource>>(
  options: GpuSessionOptions<A>
): Promise<GpuSession<A, Awaited<ReturnType<A["requestDevice"]>>>>;
/** Explicit device and adapter type arguments remain supported. */
export function createGpuSession<D extends GpuDeviceResource, A extends GpuAdapterResource<D>>(
  options: GpuSessionOptions<A>
): Promise<GpuSession<A, D>>;
export async function createGpuSession<D extends GpuDeviceResource, A extends GpuAdapterResource<D>>(
  options: GpuSessionOptions<A>
): Promise<GpuSession<A, D>> {
  const { gpu, signal } = options;
  if (!gpu) throw new Error("WebGPU unavailable");
  const cancelled = () => signal?.reason ?? new Error("WebGPU session cancelled");
  if (signal?.aborted) throw cancelled();
  const optionalFeatures = new Set(options.optionalFeatures);
  let closed = false, device: D | undefined, context: GpuCanvasResource | undefined;
  const resources = new Set<GpuBufferResource>();
  // Keep identity after cleanup without retaining closed resources.
  const adopted = new WeakSet<GpuBufferResource>();
  const track = <R extends GpuBufferResource>(resource: R): R => {
    if (!adopted.has(resource)) {
      adopted.add(resource);
      if (closed) resource.destroy();
      else resources.add(resource);
    }
    if (closed) throw cancelled();
    return resource;
  };
  const dispose = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", abort);
    const errors: unknown[] = [];
    for (const resource of resources) try { resource.destroy(); } catch (error) { errors.push(error); }
    resources.clear();
    try { context?.unconfigure(); } catch (error) { errors.push(error); }
    try { device?.destroy(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, "WebGPU cleanup failed");
  };
  const abort = () => { try { dispose(); } catch { /* abort dispatch cannot report cleanup errors */ } };
  signal?.addEventListener("abort", abort, { once: true });
  const assertActive = () => { if (closed || signal?.aborted) throw cancelled(); };
  // Race acquisition without abandoning the late device: its continuation destroys it.
  const wait = <T>(promise: PromiseLike<T>): Promise<T> => new Promise((resolve, reject) => {
    const onAbort = () => reject(cancelled());
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    Promise.resolve(promise).then(value => { signal?.removeEventListener("abort", onAbort); resolve(value); }, error => { signal?.removeEventListener("abort", onAbort); reject(error); });
  });
  try {
    const adapter = await wait(gpu.requestAdapter());
    assertActive();
    if (!adapter) throw new Error("No WebGPU adapter");
    const enabledFeatures = Object.freeze([...optionalFeatures].filter(feature => adapter.features?.has(feature)));
    assertActive();
    const pending = Promise.resolve(enabledFeatures.length
      ? adapter.requestDevice({ requiredFeatures: enabledFeatures })
      : adapter.requestDevice()).then(value => {
      if (closed || signal?.aborted) { value.destroy(); throw cancelled(); }
      device = value;
      return value;
    });
    const acquired = await wait(pending);
    assertActive();
    const session: GpuSession<A, D> = {
      adapter, device: acquired, enabledFeatures,
      get active() { return !closed; }, assertActive,
      trackBuffer: track,
      trackTexture: track,
      trackQuerySet: track,
      configure(value, configure) { assertActive(); if (context) throw new Error("WebGPU canvas already configured"); context = value; configure(); assertActive(); },
      dispose,
    };
    Promise.resolve(acquired.lost).then(info => {
      if (!closed) { try { dispose(); } finally { options.onLost?.(info); } }
    }).catch(() => {});
    return session;
  } catch (error) {
    try { dispose(); } catch (cleanup) { throw new AggregateError([error, cleanup], "WebGPU acquisition and cleanup failed"); }
    throw error;
  }
}
