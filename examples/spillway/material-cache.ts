export type Material = { version: 1; mode: 'natural' | 'survey' | 'clay' };
export type MaterialMode = Material['mode'];
export type MaterialStats = {
  requests: number;
  hits: number;
  builds: number;
  failures: number;
  stale: number;
  evictions: number;
  invalidations: number;
  entries: number;
  active: MaterialMode;
  closed: boolean;
};

/** Device-local, bounded cache. A build may finish after cancellation but cannot publish or enter the cache.
 * The caller supplies trusted build code; records never contain shader source or GPU handles. */
export class MaterialCache<T> {
  private cache = new Map<MaterialMode, T>();
  private generation = 0;
  private closed = false;
  private activeMode: MaterialMode = 'natural';
  private activeValue: T;
  private counts = { requests: 0, hits: 0, builds: 0, failures: 0, stale: 0, evictions: 0, invalidations: 0 };
  constructor(
    initial: T,
    private readonly build: (mode: MaterialMode) => Promise<T>,
    private readonly capacity = 3,
  ) {
    if (!Number.isInteger(capacity) || capacity < 1) throw Error('Invalid material cache capacity');
    this.activeValue = initial;
    this.cache.set('natural', initial);
  }
  get current(): T {
    return this.activeValue;
  }
  stats(): MaterialStats {
    return { ...this.counts, entries: this.cache.size, active: this.activeMode, closed: this.closed };
  }
  async select(value: Material, signal?: AbortSignal): Promise<'published' | 'stale'> {
    if (this.closed) throw Error('Material cache closed');
    if (
      !value ||
      typeof value !== 'object' ||
      value.version !== 1 ||
      !['natural', 'survey', 'clay'].includes(value.mode) ||
      Object.keys(value).some((k) => k !== 'version' && k !== 'mode')
    )
      throw Error('Invalid material record');
    const mode = value.mode,
      ticket = ++this.generation;
    this.counts.requests++;
    if (signal?.aborted) {
      this.counts.stale++;
      return 'stale';
    }
    const cached = this.cache.get(mode);
    if (cached !== undefined) {
      this.counts.hits++;
      this.cache.delete(mode);
      this.cache.set(mode, cached);
      this.activeValue = cached;
      this.activeMode = mode;
      return 'published';
    }
    this.counts.builds++;
    let result: T;
    try {
      result = await this.build(mode);
    } catch (error) {
      if (this.closed || ticket !== this.generation || signal?.aborted) {
        this.counts.stale++;
        return 'stale';
      }
      this.counts.failures++;
      throw error;
    }
    if (this.closed || ticket !== this.generation || signal?.aborted) {
      this.counts.stale++;
      return 'stale';
    }
    this.cache.set(mode, result);
    while (this.cache.size > this.capacity) {
      this.cache.delete(this.cache.keys().next().value!);
      this.counts.evictions++;
    }
    this.activeValue = result;
    this.activeMode = mode;
    return 'published';
  }
  /** Cancels pending work and drops warm entries; the current coherent value remains usable. */
  invalidate(): void {
    if (this.closed) return;
    ++this.generation;
    this.cache.clear();
    this.cache.set(this.activeMode, this.activeValue);
    this.counts.invalidations++;
  }
  cancel(): void {
    if (!this.closed) ++this.generation;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    ++this.generation;
    this.cache.clear();
  }
}
