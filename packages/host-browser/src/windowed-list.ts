/** Fixed-height lists for trusted browser applications. No callbacks cross the frame boundary. */
import type { UiNode } from "@loop-kit/ui";
import { createDomSurface, validateDomFrame, type DomSurface } from "./dom.js";
import { activeIn } from "./retained.js";

/** The host supplies an exclusive, vertically scrolling root and a stable, indexed data source. */
export interface WindowedListOptions {
  readonly root: HTMLElement;
  readonly key: string;
  readonly label: string;
  /** CSS pixels per row. The caller sets the viewport height and overflow on root. */
  readonly rowHeight: number;
  /** Extra rows per edge, 0–16 (default 3), plus at most one focused row. */
  readonly overscan?: number;
  readonly count: () => number;
  /** Return a row or column with a stable, unique key. Called for mounted rows only. */
  readonly row: (index: number) => UiNode;
  /** Return -1 for a deleted row. Used to follow the same editor through reordering. */
  readonly indexOf: (key: string) => number;
  /** Receives errors from automatic scroll, keyboard or resize renders. Explicit calls throw. */
  readonly onError: (error: unknown) => void;
  readonly signal?: AbortSignal;
}

/** Owns its DOM surface. Use a continuous nextEvent reader; each render supersedes queued events. */
export interface WindowedList extends Pick<DomSurface, "frame" | "nextEvent" | "dispose"> {
  /** Publish changed data; resolves on the next animation frame or disposal. */
  refresh(): Promise<void>;
  /** Reveal and focus a logical row, including one outside the current DOM. */
  focus(index: number): Promise<void>;
  /** Surface and viewport resources, not application data. */
  inspect(): ReturnType<DomSurface["inspect"]> & { readonly mounted: number; readonly observing: boolean };
}

/** Mount immediately. Fixed-height only; the same 64 KiB, depth and node limits apply to every window. */
export function createWindowedList(options: WindowedListOptions): WindowedList {
  const { root, key, label, rowHeight: height, overscan = 3, signal } = options;
  const view = root.ownerDocument.defaultView;
  if (!view || !Number.isSafeInteger(height) || height < 1 || !Number.isSafeInteger(overscan) || overscan < 0 || overscan > 16 || !label.trim()) {
    throw new TypeError("Invalid list window");
  }
  if (signal?.aborted) throw new Error("List disposed");
  const observer = new view.ResizeObserver(() => schedule());
  const surface = createDomSurface({ root });
  let closed = false, revision = 0, pending: number | undefined;
  let mounted = new Map<Element, number>();
  let anchor: { key: string; top: number; offset: number } | undefined;

  let rendering = false;
  function render(focus?: number, followAnchor = false): Promise<void> {
    if (closed) throw new Error("List disposed");
    if (rendering) throw new Error("Reentrant list refresh");
    rendering = true;
    try { return publish(focus, followAnchor); } finally { rendering = false; }
  }
  function publish(focus: number | undefined, followAnchor: boolean): Promise<void> {
    const count = options.count();
    if (!Number.isSafeInteger(count) || count < 0 || height * count > 16_000_000) throw new RangeError("Invalid list extent");
    if (focus !== undefined && (!Number.isSafeInteger(focus) || focus < 0 || focus >= count)) throw new RangeError("Invalid focus index");
    const lookup = (name: string) => {
      const index = options.indexOf(name);
      if (!Number.isSafeInteger(index) || index < -1 || index >= count) throw new RangeError("Invalid row index");
      return index;
    };
    const viewport = root.clientHeight;
    let top = root.scrollTop;
    if (focus !== undefined) {
      top = Math.min(focus * height, Math.max(top, (focus + 1) * height - viewport));
    } else if (followAnchor && anchor && anchor.top === top) {
      const index = lookup(anchor.key);
      if (index !== -1) top = index * height + anchor.offset;
    }
    top = Math.max(0, Math.min(top, count * height - viewport));
    const first = Math.floor(top / height);
    const begin = Math.max(0, first - overscan);
    const end = Math.min(count, Math.ceil((top + viewport) / height) + overscan);
    if (end - begin > 511) throw new RangeError("List exceeds frame budget");
    const indices = Array.from({ length: end - begin }, (_, i) => begin + i);
    const active = activeIn(root);
    // Preserve the old editor until target.focus() dispatches its change. The
    // focusout refresh then releases this one-row exception.
    if (active) {
      for (const el of mounted.keys()) {
        if (!el.contains(active)) continue;
        const index = lookup((el as HTMLElement).dataset.loopKey!);
        if (index >= 0 && index < begin) indices.unshift(index);
        if (index >= end) indices.push(index);
        break;
      }
    }
    if (focus !== undefined && !indices.includes(focus)) throw new Error("Cannot focus a hidden viewport");
    const children = indices.map(index => options.row(index));
    // Validate data before using any returned fields, even a row key.
    const frame = validateDomFrame({ revision, root: { key, label, type: "list", children } });
    const rows = frame.root.children!;
    rows.forEach((node, i) => {
      if ((node.type !== "row" && node.type !== "column") || lookup(node.key) !== indices[i]) throw new Error("Inconsistent list row");
      if (focus === indices[i] && (node.disabled || node.loading)) throw new Error("Cannot focus a disabled row");
    });
    if (closed) throw new Error("List disposed");
    const done = surface.render(frame);
    if (closed) return Promise.resolve(done);
    revision++;
    const list = root.firstElementChild as HTMLElement;
    if (revision === 1) Object.assign(list.style, { position: "relative", margin: "0", padding: "0", overflowAnchor: "none" });
    const extent = `${height * count}px`;
    if (list.style.height !== extent) list.style.height = extent;
    const previous = mounted;
    mounted = new Map();
    let target: HTMLElement | undefined;
    indices.forEach((index, i) => {
      const item = list.children[i] as HTMLElement;
      mounted.set(item, index);
      if (!previous.has(item)) Object.assign(item.style, { position: "absolute", insetInline: "0", height: `${height}px`, boxSizing: "border-box" });
      if (previous.get(item) !== index) {
        item.setAttribute("aria-posinset", String(index + 1));
        item.style.top = `${height * index}px`;
      }
      if (item.getAttribute("aria-setsize") !== String(count)) item.setAttribute("aria-setsize", String(count));
      if (index === focus) target = item;
    });
    if (root.scrollTop !== top) root.scrollTop = top;
    const row = rows[indices.indexOf(first)];
    anchor = row && { key: row.key, top, offset: top - first * height };
    target?.focus({ preventScroll: true });
    return Promise.resolve(done);
  }

  const schedule = () => {
    if (pending !== undefined || closed) return;
    pending = view.requestAnimationFrame(() => {
      pending = undefined;
      try { void render(); } catch (error) { options.onError(error); }
    });
  };
  const navigate = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const index = mounted.get(event.target as Element);
    if (index === undefined) return; // Never intercept editor keys.
    const page = Math.max(1, Math.floor(root.clientHeight / height));
    const step = { ArrowUp: -1, ArrowDown: 1, PageUp: -page, PageDown: page, Home: -Infinity, End: Infinity };
    if (!Object.hasOwn(step, event.key)) return;
    event.preventDefault();
    try {
      const next = index + step[event.key as keyof typeof step];
      void render(Math.max(0, Math.min(options.count() - 1, next)));
    } catch (error) { options.onError(error); }
  };
  function dispose() {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", dispose);
    observer.disconnect();
    root.removeEventListener("scroll", schedule);
    root.removeEventListener("keydown", navigate);
    root.removeEventListener("focusout", schedule);
    if (pending !== undefined) view!.cancelAnimationFrame(pending);
    pending = undefined;
    mounted.clear();
    surface.dispose();
  }
  signal?.addEventListener("abort", dispose, { once: true });
  root.addEventListener("scroll", schedule);
  root.addEventListener("keydown", navigate);
  root.addEventListener("focusout", schedule);
  observer.observe(root);
  try { void render(); } catch (error) { dispose(); throw error; }
  return {
    get frame() { return surface.frame; },
    nextEvent: () => surface.nextEvent(),
    refresh: () => render(undefined, true),
    focus: index => render(index),
    inspect() {
      const state = surface.inspect();
      return { ...state, mounted: mounted.size, observing: !closed, listeners: state.listeners + (closed ? 0 : 3), pendingFrames: state.pendingFrames + Number(pending !== undefined) };
    },
    dispose,
  };
}
