import type { FieldPage, Camera } from './field-logic.js';
import type { createFieldRenderer } from './field-renderer.js';
import { importGate, parseProfile, type Profile } from './profile.js';

// Elapsed time is milliseconds from the beginning of this 8-second view.
export type BuildEvent = { id: string; stage: number; elapsedMs: number; durationMs: number };
export const MAX_EVENTS = 100_000;
export const BUCKET_MS = 1_000;
export function parseEvents(json: string): BuildEvent[] {
  const input: unknown = JSON.parse(json);
  if (!Array.isArray(input) || input.length < 1 || input.length > MAX_EVENTS)
    throw Error('Expected an array of 1–100000 events');
  const ids = new Set<string>();
  return input.map((v: unknown, i): BuildEvent => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error(`Invalid event ${i}`);
    const x = v as Record<string, unknown>;
    if (typeof x.id !== 'string' || x.id.length < 1 || x.id.length > 200 || ids.has(x.id))
      throw Error(`Invalid or duplicate id at ${i}`);
    if (
      typeof x.stage !== 'number' ||
      !Number.isInteger(x.stage) ||
      x.stage < 0 ||
      x.stage > 7 ||
      typeof x.elapsedMs !== 'number' ||
      !Number.isFinite(x.elapsedMs) ||
      x.elapsedMs < 0 ||
      x.elapsedMs >= 8 * BUCKET_MS ||
      typeof x.durationMs !== 'number' ||
      !Number.isFinite(x.durationMs) ||
      x.durationMs < 0 ||
      x.durationMs > 1_000_000
    )
      throw Error(`Invalid values at ${i}`);
    ids.add(x.id);
    return { id: x.id, stage: x.stage, elapsedMs: x.elapsedMs, durationMs: x.durationMs };
  });
}
export function generated(count = MAX_EVENTS): BuildEvent[] {
  if (!Number.isInteger(count) || count < 1 || count > MAX_EVENTS) throw Error('Invalid count');
  return Array.from({ length: count }, (_, i) => ({
    id: `build-${i}`,
    stage: i % 8,
    elapsedMs: (Math.floor(i / 8) % 8) * BUCKET_MS + (i % 997),
    durationMs: 10 + ((i * 17) % 1000),
  }));
}
const pageOf = (e: BuildEvent) => e.stage * 8 + Math.floor(e.elapsedMs / BUCKET_MS);
type Cell = { sum: number; heap: BuildEvent[] };
// Indexed max heaps allow arbitrary point correction without scanning a cell.
export class Timeline {
  readonly events = new Map<string, BuildEvent>();
  private positions = new Map<string, number>();
  private cells: Cell[] = Array.from({ length: 64 }, () => ({ sum: 0, heap: [] }));
  private history: { id: string; duration: number }[] = [];
  constructor(events: readonly BuildEvent[]) {
    // Validate callers as well as the JSON path and keep ownership of records.
    for (const e of parseEvents(JSON.stringify(events))) {
      this.events.set(e.id, e);
      const c = this.cells[pageOf(e)];
      c.sum += e.durationMs;
      this.positions.set(e.id, c.heap.length);
      c.heap.push(e);
      this.up(c.heap, c.heap.length - 1);
    }
  }
  private better(a: BuildEvent, b: BuildEvent): boolean {
    return a.durationMs > b.durationMs || (a.durationMs === b.durationMs && a.id < b.id);
  }
  private swap(h: BuildEvent[], a: number, b: number) {
    [h[a], h[b]] = [h[b], h[a]];
    this.positions.set(h[a].id, a);
    this.positions.set(h[b].id, b);
  }
  private up(h: BuildEvent[], start: number) {
    let i = start;
    while (i > 0) {
      const p = Math.floor((i - 1) / 2);
      if (!this.better(h[i], h[p])) break;
      this.swap(h, i, p);
      i = p;
    }
  }
  private down(h: BuildEvent[], start: number) {
    let i = start;
    for (;;) {
      let best = i,
        l = i * 2 + 1,
        r = l + 1;
      if (l < h.length && this.better(h[l], h[best])) best = l;
      if (r < h.length && this.better(h[r], h[best])) best = r;
      if (best === i) break;
      this.swap(h, i, best);
      i = best;
    }
  }
  stats(slot: number) {
    if (!Number.isInteger(slot) || slot < 0 || slot >= 64) throw Error('Invalid page');
    const c = this.cells[slot];
    return { count: c.heap.length, sum: c.sum, slowest: c.heap[0] ? { ...c.heap[0] } : undefined };
  }
  page(slot: number): FieldPage {
    const s = this.stats(slot),
      mean = s.count ? s.sum / s.count : 0,
      heat = Math.min(mean / 1000, 1);
    return {
      slot,
      cells: 8,
      origin: [(slot % 8) * 3, Math.floor(slot / 8) * 3],
      extent: 2.8,
      baseHeight: Math.log1p(mean) / 2,
      amplitude: 0,
      moisture: 0,
      rgb: [0.15 + heat * 0.8, 0.55 - heat * 0.35, 0.7 - heat * 0.5],
    };
  }
  pages(): FieldPage[] {
    return Array.from({ length: 64 }, (_, i) => this.page(i));
  }
  correct(id: string, duration: number, remember = true): number {
    const e = this.events.get(id);
    if (!e || !Number.isFinite(duration) || duration < 0 || duration > 1_000_000)
      throw Error('Unknown id or invalid duration');
    const slot = pageOf(e),
      c = this.cells[slot],
      i = this.positions.get(id)!;
    if (remember) {
      if (this.history.length >= 128) this.history.shift();
      this.history.push({ id, duration: e.durationMs });
    }
    c.sum += duration - e.durationMs;
    e.durationMs = duration;
    this.up(c.heap, i);
    this.down(c.heap, this.positions.get(id)!);
    return slot;
  }
  undo(): number | undefined {
    const entry = this.history.pop();
    return entry ? this.correct(entry.id, entry.duration, false) : undefined;
  }
}
export function naive(events: Iterable<BuildEvent>): { count: number; sum: number }[] {
  const cells = Array.from({ length: 64 }, () => ({ count: 0, sum: 0 }));
  for (const e of events) {
    const c = cells[pageOf(e)];
    c.count++;
    c.sum += e.durationMs;
  }
  return cells;
}

type Renderer = Pick<Awaited<ReturnType<typeof createFieldRenderer>>, 'draw' | 'lost' | 'close'>;
// Host supplies the fixed, trusted kernel; the optional factory permits isolated host tests.
export async function mountTimeline(
  root: HTMLElement,
  kernel: string,
  factory?: (canvas: HTMLCanvasElement, kernel: string) => Promise<Renderer>,
): Promise<() => void> {
  const canvas = root.querySelector<HTMLCanvasElement>('canvas')!;
  let renderer: Renderer | undefined, rendererError: unknown;
  try {
    renderer = await (factory ?? (await import('./field-renderer.js')).createFieldRenderer)(canvas, kernel);
  } catch (error) {
    rendererError = error;
  }
  const camera: Camera = { eye: [35, 38, -40], target: [11, 0, 11], fovY: 0.8 };
  let model = new Timeline(generated()),
    pages = model.pages(),
    selected = 0,
    closed = false,
    drawable = !!renderer;
  let profile: Profile | undefined;
  const gate = importGate(),
    lifetime = new AbortController();
  const list = root.querySelector<HTMLOListElement>('#pages')!,
    detail = root.querySelector<HTMLElement>('#detail')!,
    status = root.querySelector<HTMLElement>('#status')!;
  const profileDetail = root.querySelector<HTMLElement>('#profile-detail');
  const input = root.querySelector<HTMLInputElement>('#duration')!,
    file = root.querySelector<HTMLInputElement>('#json')!;
  const buttons: HTMLButtonElement[] = [],
    items: HTMLLIElement[] = [];
  let released = false;
  function releaseRenderer() {
    if (!released) {
      released = true;
      try {
        renderer?.close();
      } catch {
        /* teardown must still remove handlers */
      }
    }
  }
  function updateButton(slot: number) {
    const s = model.stats(slot),
      b = buttons[slot];
    b.textContent = `Stage ${Math.floor(slot / 8) + 1}, ${slot % 8}–${(slot % 8) + 1}s: ${s.count} events, mean ${s.count ? (s.sum / s.count).toFixed(1) : '0'} ms`;
    b.setAttribute('aria-pressed', String(slot === selected));
    b.tabIndex = slot === selected ? 0 : -1;
  }
  function select(slot: number) {
    gate.invalidate();
    const old = selected;
    selected = slot;
    updateButton(old);
    updateButton(slot);
    const s = model.stats(slot);
    detail.textContent = s.slowest
      ? `Longest recorded event in this page: ${s.slowest.id}, ${s.slowest.durationMs} ms. Duration alone does not establish cause. Corrections are hypothetical.`
      : 'No events on this page.';
    input.value = s.slowest ? String(s.slowest.durationMs) : '';
  }
  function showProfile() {
    if (!profileDetail) return;
    if (!profile) {
      profileDetail.textContent = 'No frame profile loaded.';
      return;
    }
    const f = profile.firstLate;
    profileDetail.textContent = f
      ? `${profile.frames} frames. First frame above the 120 Hz input-to-CPU-present budget: frame ${f.frameId}, ${(f.inputToPresentUs / 1000).toFixed(3)} ms. Observed stages: ${f.stages.map((s) => `${s.name}: ${s.ms === null ? 'unavailable' : `${s.ms.toFixed(3)} ms`}`).join('; ')}. Timings may overlap and do not establish a cause or display presentation.`
      : `${profile.frames} frames; none exceeds the 120 Hz input-to-CPU-present budget. This does not rule out late scheduled or display presentation.`;
  }
  function draw() {
    if (closed || !drawable || !renderer) return;
    try {
      const c = renderer.draw(pages, camera);
      status.textContent = `Renderer changed ${c.changedPages} pages; ${c.descriptorBytes} descriptor bytes.`;
    } catch (error) {
      drawable = false;
      releaseRenderer();
      status.textContent = `Rendering stopped: ${String(error)}. Data controls remain available; reload to retry.`;
    }
  }
  function refresh(slot: number) {
    pages[slot] = model.page(slot);
    updateButton(slot);
    select(selected);
    draw();
  }
  function listen(target: EventTarget, type: string, handler: EventListener) {
    target.addEventListener(type, handler, { signal: lifetime.signal });
  }
  let observer: ResizeObserver | undefined;
  try {
    for (let slot = 0; slot < 64; slot++) {
      const li = root.ownerDocument.createElement('li'),
        b = root.ownerDocument.createElement('button');
      b.type = 'button';
      listen(b, 'click', () => select(slot));
      li.append(b);
      list.append(li);
      items.push(li);
      buttons.push(b);
    }
    listen(input, 'input', () => gate.invalidate());
    listen(root.querySelector<HTMLButtonElement>('#correct')!, 'click', () => {
      gate.invalidate();
      try {
        const s = model.stats(selected).slowest;
        if (!s || input.value.trim() === '') throw Error('Select a populated page and enter a duration');
        refresh(model.correct(s.id, Number(input.value)));
      } catch (error) {
        status.textContent = String(error);
      }
    });
    listen(root.querySelector<HTMLButtonElement>('#undo')!, 'click', () => {
      gate.invalidate();
      const slot = model.undo();
      if (slot !== undefined) refresh(slot);
      else status.textContent = 'Nothing to undo.';
    });
    listen(list, 'keydown', ((e: KeyboardEvent) => {
      let next = selected;
      if (e.key === 'ArrowRight') next++;
      else if (e.key === 'ArrowLeft') next--;
      else if (e.key === 'ArrowDown') next += 8;
      else if (e.key === 'ArrowUp') next -= 8;
      else return;
      e.preventDefault();
      select(Math.max(0, Math.min(63, next)));
      buttons[selected].focus();
    }) as EventListener);
    listen(file, 'change', () => {
      const f = file.files?.[0];
      file.value = '';
      gate.invalidate();
      if (!f) return;
      void gate.run(
        async () => {
          if (f.size > 20_000_000) throw Error('File exceeds 20 MB');
          const text = await f.text(),
            trimmed = text.trim();
          let isProfile = !trimmed.startsWith('[');
          if (!isProfile) {
            const data: unknown = JSON.parse(trimmed);
            isProfile =
              Array.isArray(data) && !!data[0] && typeof data[0] === 'object' && 'frameId' in data[0];
          }
          const parsed = isProfile ? parseProfile(text) : undefined;
          return { next: new Timeline(parsed ? parsed.events : parseEvents(text)), parsed };
        },
        ({ next, parsed }) => {
          model = next;
          profile = parsed;
          pages = model.pages();
          for (let i = 0; i < 64; i++) updateButton(i);
          select(0);
          showProfile();
          draw();
        },
        (error) => {
          status.textContent = `Import failed; previous data retained: ${String(error)}`;
        },
      );
    });
    const resize = () => draw(),
      view = root.ownerDocument.defaultView;
    if (view) {
      listen(view, 'resize', resize);
      if (view.ResizeObserver) {
        observer = new view.ResizeObserver(resize);
        observer.observe(canvas);
      }
    }
    for (let i = 0; i < 64; i++) updateButton(i);
    select(0);
    showProfile();
    draw();
    if (!renderer)
      status.textContent = `Rendering unavailable: ${String(rendererError)}. Data controls remain available.`;
    if (renderer)
      void renderer.lost.then(
        () => {
          if (!closed && drawable) {
            drawable = false;
            releaseRenderer();
            status.textContent =
              'GPU device lost; data controls remain available. Reload to restart rendering.';
          }
        },
        (error) => {
          if (!closed && drawable) {
            drawable = false;
            releaseRenderer();
            status.textContent = `GPU error: ${String(error)}. Reload to restart rendering.`;
          }
        },
      );
    return () => {
      if (closed) return;
      closed = true;
      gate.close();
      lifetime.abort();
      observer?.disconnect();
      items.forEach((item) => item.remove());
      releaseRenderer();
    };
  } catch (error) {
    closed = true;
    gate.close();
    lifetime.abort();
    observer?.disconnect();
    items.forEach((item) => item.remove());
    releaseRenderer();
    throw error;
  }
}
