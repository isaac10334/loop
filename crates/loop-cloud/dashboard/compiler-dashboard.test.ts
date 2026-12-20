import { expect, mock, test } from "bun:test";
import { validateFrame } from "@loop-kit/ui";

// Headless semantic surface and fake same-origin transport: no server or assets.
test("compiler jobs are opt-in, selected on demand, refreshed and explicitly cancelled without stale token disclosure", async () => {
  let frame: any;
  let receiver: ((event: any) => void) | undefined;
  const pending: any[] = [];
  const controller = new AbortController();
  const surface = {
    render(value: any) { validateFrame(value); frame = value; return Promise.resolve(); },
    nextEvent() { return new Promise(resolve => { const event = pending.shift(); if (event) resolve(event); else receiver = resolve; }); },
  };
  mock.module("@loop-kit/host-browser", () => ({ createDomSurface: () => surface }));
  mock.module("@loop-kit/host", () => ({ createHost: () => {
    let provider: any;
    return { provide(_cap: any, p: any) { provider = p; }, scope() { return {
      signal: controller.signal, acquire: async () => ({ value: provider.create({ signal: controller.signal }) }),
    }; }, dispose() { controller.abort(); return Promise.resolve(); } };
  } }));
  const handlers: Record<string, (() => void)[]> = {};
  const token: any = { value: "", type: "", setAttribute() {}, addEventListener(type: string, fn: () => void) { (handlers[type] ??= []).push(fn); } };
  const org = { value: "local" }, project = { value: "default" };
  const root: any = { inert: false, addEventListener() {}, contains: () => false,
    querySelector(selector: string) {
      if (selector.includes("input:org")) return org;
      if (selector.includes("input:project")) return project;
      return { after() {} };
    },
  };
  (globalThis as any).document = { getElementById: () => root, createElement: () => token, activeElement: null };
  (globalThis as any).window = { addEventListener() {} };
  (globalThis as any).localStorage = { removeItem() {} };
  (globalThis as any).Element = class {};
  (globalThis as any).HTMLInputElement = class {};
  const id = "a".repeat(32), unknownId = "b".repeat(32);
  const orgs = { org: { id: "o1", slug: "local" }, projects: [{ id: "p1", org_id: "o1", slug: "default" }] };
  const legacy = { id: "legacy", org_id: "o1", project_id: "p1", status: "queued", logs: ["legacy log"] };
  const job = { id, project: "default", status: "queued", generation: 0, events: [] };
  const unknown = { ...job, id: unknownId, status: "new-status" };
  let compiler = false, cancelled = false, failList = false, defer = false;
  let resolveRead: ((response: Response) => void) | undefined;
  const calls: { path: string; method: string; token: string | null }[] = [];
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init = {}) => {
    const path = String(input), method = init.method ?? "GET";
    calls.push({ path, method, token: new Headers(init.headers).get("Authorization") });
    if (path === "/healthz") return json({ status: "ok", ...(compiler && { compiler: true }) });
    if (path.startsWith("/api/v1/components?")) return json({ components: [] });
    if (path === "/api/v1/orgs") return json(orgs);
    if (path === "/api/v1/builds") return json({ jobs: [legacy] });
    if (path.startsWith("/api/v1/compilations?")) return failList ? json({}, 403) : json([{ ...job, status: cancelled ? "cancelled" : "queued" }, unknown]);
    if (path.endsWith("/cancel")) { cancelled = true; return json({ ...job, status: "cancelled", events: [{ seq: 2, generation: 0, kind: "cancelled", at_ms: 2 }] }); }
    if (path.includes(`/api/v1/compilations/${id}?`)) {
      if (defer) return new Promise<Response>(resolve => { resolveRead = resolve; });
      return json({ ...job, status: cancelled ? "cancelled" : "running", events: [{ seq: 1, generation: 1, kind: "running", at_ms: 1 }] });
    }
    throw new Error(`Unexpected request ${path}`);
  }) as typeof fetch;
  const wait = async (condition: () => boolean) => {
    for (let n = 0; n < 200; n++) { if (condition()) return; await new Promise(r => setTimeout(r, 1)); }
    throw new Error("dashboard did not settle");
  };
  const event = async (key: string, type = "press", value?: unknown) => {
    const previous = frame?.revision ?? -1;
    const item = { key, type, value };
    if (receiver) { const deliver = receiver; receiver = undefined; deliver(item); } else pending.push(item);
    await wait(() => frame?.revision > previous && !root.inert);
  };
  const shown = () => JSON.stringify(frame);
  const count = (part: string) => calls.filter(call => call.path.includes(part)).length;
  try {
    await import("./app");
    await wait(() => !!frame && !root.inert);
    token.value = "first-token"; handlers.input![0]!();
    await event("btn:connect");
    await event("tabs:btn:builds");
    expect(shown()).toContain("legacy log");
    expect(count("/compilations")).toBe(0);
    compiler = true;
    await event("btn:refresh-builds");
    expect(shown()).toContain(`Compiler · ${id}`);
    expect(shown()).toContain("NEW-STATUS");
    expect(count(`/${id}?`)).toBe(0);
    expect(count("/cancel")).toBe(0);
    expect(shown()).not.toContain(`Cancel Build ${unknownId}`);
    await event("list:builds", "select", `build:row:1:${id.slice(0, 24)}`);
    expect(shown()).toContain("#1 · running · generation 1 · 1");
    expect(count(`/${id}?`)).toBe(1);
    await event("btn:refresh-builds");
    expect(count(`/${id}?`)).toBe(2);
    expect(shown()).toContain("#1 · running");
    await event(`btn:cancel-build:1:compiler:${id}`, "change");
    await event(`btn:cancel-build:1:compiler:${unknownId}`, "activate");
    expect(count("/cancel")).toBe(0);
    await event(`btn:cancel-build:1:compiler:${id}`, "activate");
    expect(count("/cancel")).toBe(1);
    expect(shown()).toContain("#2 · cancelled");
    expect(calls.filter(call => call.path.includes("/compilations")).every(call => call.token === "Bearer first-token")).toBe(true);
    failList = true;
    await event("btn:refresh-builds");
    expect(shown()).toContain("Compiler jobs unavailable");
    expect(shown()).toContain("legacy log");
    failList = false; cancelled = false;
    await event("btn:refresh-builds");
    defer = true;
    const previous = frame.revision;
    const item = { key: "list:builds", type: "select", value: `build:row:1:${id.slice(0, 24)}` };
    if (receiver) { const deliver = receiver; receiver = undefined; deliver(item); } else pending.push(item);
    await wait(() => !!resolveRead);
    token.value = "second-token"; handlers.input![0]!();
    expect(shown()).not.toContain(id);
    resolveRead!(json({ ...job, events: [{ seq: 99, generation: 1, kind: "running", at_ms: 99 }] }));
    await wait(() => frame.revision > previous && !root.inert);
    expect(shown()).not.toContain(id);
    expect(shown()).not.toContain("#99");
    expect(shown()).not.toContain("legacy log");
  } finally {
    controller.abort();
    globalThis.fetch = originalFetch;
  }
});
