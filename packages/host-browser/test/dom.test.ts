import { test, expect } from "bun:test";
import { createDomSurface, semanticDom, validateDomFrame } from "../src/index.js";
test("data-only plugin uses public runtime export", () => {
  const plugin = semanticDom({ key: "dom", root: "#app" });
  expect(plugin.runtime[0]?.entry).toEqual({ specifier: "@loop-kit/host-browser", export: "setup" });
  expect(() => semanticDom({ key: "bad", root: "body > script" })).toThrow();
});
test("safe data validation rejects accessor/prototype/unknown properties before reading", () => {
  let touched = false;
  const accessor = { get revision() { touched = true; return 0; }, root: { key: "a", type: "text" } };
  expect(() => validateDomFrame(accessor)).toThrow(); expect(touched).toBe(false);
  const bad = [Object.assign(Object.create({ evil: true }), { revision: 0 }), { revision: 0, root: { key: "a", type: "text", html: "<img>" } }, { revision: 0, root: { key: "a", type: "button", text: "Unlabelled" } }, { revision: 0, root: { key: "a", type: "text", properties: { style: "color:red" } } }];
  for (const frame of bad) expect(() => validateDomFrame(frame)).toThrow();
  const valid = validateDomFrame({ revision: 0, root: { key: "a", type: "text", text: "<script>not HTML</script>" } });
  expect(valid.root.text).toContain("<script>");
});
test("DOM frames accept a labeled numeric range but reject bounds a browser would sanitize", () => {
  const root = { key: "hours", type: "range", label: "Hours", min: 0, max: 24, step: 1, value: 6 };
  expect(validateDomFrame({ revision: 0, root }).root).toEqual(root);
  for (const patch of [{ max: -1 }, { step: 0 }, { value: 25 }, { value: 6.5 }]) {
    expect(() => validateDomFrame({ revision: 0, root: { ...root, ...patch } })).toThrow("Invalid range");
  }
});
test("frame UTF8 bounds and duplicate keys", () => {
  expect(() => validateDomFrame({ revision: 0, root: { key: "r", type: "column", children: [{ key: "same", type: "text" }, { key: "same", type: "text" }] } })).toThrow();
  expect(() => validateDomFrame({ revision: 0, root: { key: "r", type: "column", children: Array.from({ length: 10 }, (_, n) => ({ key: `t${n}`, type: "text", text: "€".repeat(4000) })) } })).toThrow();
});

test("sparse or mistyped collections cannot reach a partial DOM commit", () => {
  for (const options of [Array(3), false, null, Object.assign([], { extra: true })]) {
    expect(() => validateDomFrame({ revision: 0, root: { key: "a", type: "select", label: "Pick", options } })).toThrow();
  }
  expect(() => validateDomFrame({ revision: 0, root: { key: "a", type: "row", children: Array(1) } })).toThrow();
});

function createFakeDom(initialReducedMotion = false) {
  let nowMs = 0;
  let nextId = 1;
  const rafs = new Map<number, () => void>();
  const timers = new Map<number, { at: number; fn: () => void }>();
  const motionListeners = new Set<(e: { matches: boolean }) => void>();
  let reducedMotion = initialReducedMotion;

  class FakeText {
    constructor(public data: string) {}
  }
  class FakeElement {
    dataset: Record<string, string> = {};
    attrs = new Map<string, string>();
    children: (FakeElement | FakeText)[] = [];
    listeners = new Map<string, Set<EventListener>>();
    type = "";
    disabled = false;
    value = "";
    checked = false;
    min = "";
    max = "";
    step = "";
    maxLength = 0;
    tabIndex = 0;
    constructor(public tagName: string, public ownerDocument: FakeDocument) {}
    setAttribute(k: string, v: string) { this.attrs.set(k, v); }
    getAttribute(k: string) { return this.attrs.get(k) ?? null; }
    append(...items: (FakeElement | FakeText)[]) { this.children.push(...items); }
    replaceChildren(...items: (FakeElement | FakeText)[]) { this.children = [...items]; }
    addEventListener(type: string, fn: EventListener) {
      let set = this.listeners.get(type);
      if (!set) { set = new Set(); this.listeners.set(type, set); }
      set.add(fn);
    }
    removeEventListener(type: string, fn: EventListener) { this.listeners.get(type)?.delete(fn); }
    contains(_el: unknown) { return false; }
    querySelectorAll(_sel: string) { return []; }
  }
  class FakeDocument {
    activeElement = null;
    defaultView = {
      performance: { now: () => nowMs },
      requestAnimationFrame: (fn: () => void) => {
        const id = nextId++;
        rafs.set(id, fn);
        return id;
      },
      cancelAnimationFrame: (id: number) => { rafs.delete(id); },
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextId++;
        timers.set(id, { at: nowMs + ms, fn });
        return id;
      },
      clearTimeout: (id: number) => { timers.delete(id); },
      matchMedia: (_query: string) => ({
        get matches() { return reducedMotion; },
        addEventListener: (_type: string, fn: (e: { matches: boolean }) => void) => { motionListeners.add(fn); },
        removeEventListener: (_type: string, fn: (e: { matches: boolean }) => void) => { motionListeners.delete(fn); },
      }),
    };
    createElement(tag: string) { return new FakeElement(tag.toUpperCase(), this); }
    createTextNode(text: string) { return new FakeText(text); }
  }
  const doc = new FakeDocument();
  const root = doc.createElement("main");
  const flushRafs = () => {
    const batch = [...rafs.entries()];
    rafs.clear();
    for (const [, fn] of batch) fn();
  };
  const advance = (ms: number) => {
    nowMs += ms;
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.at <= nowMs) {
        timers.delete(id);
        entry.fn();
      }
    }
    flushRafs();
  };
  const setReducedMotion = (value: boolean) => {
    reducedMotion = value;
    for (const fn of [...motionListeners]) fn({ matches: value });
  };
  return { root: root as unknown as HTMLElement, rawRoot: root, rafs, timers, motionListeners, advance, flushRafs, setReducedMotion };
}

test("live readout patches metric/text in-place, coalesces bursts, caps reduced-motion rate and disposes cleanly", async () => {
  const dom = createFakeDom(false);
  const surface = createDomSurface({ root: dom.root });
  const renderDone = surface.render({
    revision: 0,
    root: {
      key: "panel",
      type: "column",
      children: [
        { key: "fps", type: "metric", label: "FPS", text: "0" },
        { key: "status", type: "text", text: "idle" },
        { key: "name", type: "input", label: "Name", value: "alpha" },
        { key: "go", type: "button", label: "Go", text: "Go" },
      ],
    },
  });
  dom.flushRafs();
  await renderDone;

  const panelEl = dom.rawRoot.children[0] as any;
  const childElements = panelEl.children.filter((c: any) => "tagName" in c);
  const fpsEl = childElements[0];
  const fpsTextNode = fpsEl.children[0];
  const inputEl = childElements[2];
  const buttonEl = childElements[3];

  const controller = new AbortController();
  const live = surface.createLiveReadout({ maxHz: 120, reducedMotionMaxHz: 4, signal: controller.signal });
  expect(surface.inspect().liveChannels).toBe(1);
  expect(live.inspect().effectiveMaxHz).toBe(120);

  // Interactive controls cannot be targeted by high-frequency live readouts.
  expect(() => live.update({ key: "name", text: "hijack" })).toThrow("leaf metric or text");
  expect(() => live.update({ key: "go", text: "hijack" })).toThrow("leaf metric or text");
  expect(() => live.update({ key: "panel", text: "hijack" })).toThrow("leaf metric or text");

  // Burst updates coalesce before flush; sibling elements are untouched.
  live.update({ key: "fps", text: "118.4" });
  live.update({ key: "fps", text: "119.2" });
  live.update({ key: "fps", text: "120.0", label: "Frame rate" });
  expect(live.inspect().coalescedUpdates).toBe(2);
  dom.advance(10);
  expect(fpsTextNode.data).toBe("120.0");
  expect(fpsEl.getAttribute("aria-live")).toBe("off");
  expect(fpsEl.getAttribute("aria-label")).toBe("Frame rate");
  expect(panelEl.children.filter((c: any) => "tagName" in c)[2]).toBe(inputEl);
  expect(panelEl.children.filter((c: any) => "tagName" in c)[3]).toBe(buttonEl);

  // Reduced-motion lowers effectiveMaxHz and rate-limits flushes via timer.
  dom.setReducedMotion(true);
  expect(live.inspect().effectiveMaxHz).toBe(4);
  live.update({ key: "fps", text: "60.0" });
  dom.advance(50);
  expect(fpsTextNode.data).toBe("120.0"); // Throttled until ~250ms interval elapses.
  dom.advance(250);
  expect(fpsTextNode.data).toBe("60.0");

  // Unknown key is dropped cleanly on flush without throwing.
  live.update({ key: "missing", text: "nope" });
  dom.advance(300);
  expect(live.inspect().droppedUpdates).toBe(1);

  // Scope/signal abort disposes channel and cleans up timers/listeners.
  controller.abort();
  expect(live.inspect().closed).toBe(true);
  expect(surface.inspect().liveChannels).toBe(0);
  expect(dom.motionListeners.size).toBe(0);
  expect(() => live.update({ key: "fps", text: "0" })).toThrow("Live readout disposed");

  // Surface disposal also disposes any remaining channels.
  const second = surface.createLiveReadout({ maxHz: 60, live: "polite" });
  second.update({ key: "status", text: "running" });
  surface.dispose();
  expect(second.inspect().closed).toBe(true);
  expect(dom.rafs.size).toBe(0);
  expect(dom.timers.size).toBe(0);
  expect(dom.motionListeners.size).toBe(0);
});
