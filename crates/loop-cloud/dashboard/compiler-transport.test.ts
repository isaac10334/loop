import { afterEach, describe, expect, test } from "bun:test";
import { createHttpCloudClient } from "./app";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const config = { baseUrl: "", token: "secret", org: "local", project: "default" };
const id = "a".repeat(32);
const orgs = { org: { id: "o1", slug: "local" }, projects: [
  { id: "p1", org_id: "o1", slug: "default" },
  { id: "p2", org_id: "other", slug: "private" },
] };
const build = { id, project: "default", status: "queued", generation: 0, events: [], source: "NEVER DISPLAY", source_sha256: "hash", pins: {} };

function fake(handler: (path: string, init: RequestInit) => unknown) {
  const calls: { path: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (input, init = {}) => {
    const path = String(input);
    calls.push({ path, init });
    const body = handler(path, init);
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

describe("compiler bearer transport", () => {
  test("lists, reads events, cancels only when called; no source or private fields enter job shape", async () => {
    const calls = fake((path) => path === "/api/v1/orgs" ? orgs : path.includes("?project=") ? [build] : {
      ...build, status: path.endsWith("/cancel") ? "cancelled" : "running", generation: 1,
      events: [{ seq: 1, generation: 1, kind: "running", at_ms: 1234, worker: "worker-1", source: "SECRET" }],
      error: { code: "malformed", line: 3, column: 4, message: "SECRET" },
    });
    const client = createHttpCloudClient(new AbortController().signal);
    const listed = await client.listCompilations(config);
    expect(listed).toHaveLength(1);
    expect(calls.map(c => c.path)).toEqual(["/api/v1/orgs", "/api/v1/compilations?project=default"]);
    const detail = await client.readCompilation(config, id);
    expect(detail.logs).toEqual(["#1 · running · generation 1 · 1234 · worker-1", "Diagnostic: malformed (3:4)"]);
    expect(JSON.stringify([listed, detail])).not.toContain("SECRET");
    expect(calls.some(c => c.path.endsWith("/cancel"))).toBe(false);
    const cancelled = await client.cancelCompilation(config, id);
    expect(cancelled.status).toBe("cancelled");
    expect(calls.at(-1)?.init.method).toBe("POST");
    for (const call of calls) {
      expect(new Headers(call.init.headers).get("Authorization")).toBe("Bearer secret");
      expect(call.init.credentials).toBe("omit");
      expect(call.init.redirect).toBe("error");
      expect(call.init.mode).toBe("same-origin");
    }
  });

  test("rejects mismatched organization, absent project, cross-project jobs and mismatched detail", async () => {
    let response: unknown = { ...orgs, org: { id: "o1", slug: "other" } };
    const calls = fake(path => path === "/api/v1/orgs" ? response : [build]);
    const client = createHttpCloudClient(new AbortController().signal);
    await expect(client.listCompilations(config)).rejects.toThrow();
    expect(calls).toHaveLength(1);
    response = orgs;
    await expect(client.listCompilations({ ...config, project: "private" })).rejects.toThrow();
    await expect(client.listCompilations({ ...config, project: "" })).rejects.toThrow();
    globalThis.fetch = (async (input) => new Response(JSON.stringify(String(input) === "/api/v1/orgs" ? orgs : [{ ...build, project: "private" }]))) as typeof fetch;
    await expect(client.listCompilations(config)).rejects.toThrow();
    globalThis.fetch = (async (input) => new Response(JSON.stringify(String(input) === "/api/v1/orgs" ? orgs : { ...build, id: "b".repeat(32) }))) as typeof fetch;
    await expect(client.readCompilation(config, id)).rejects.toThrow();
  });

  test("rejects malformed event data and renders unknown status safely", async () => {
    let row: unknown = { ...build, status: "future-state" };
    fake(path => path === "/api/v1/orgs" ? orgs : row);
    const client = createHttpCloudClient(new AbortController().signal);
    expect((await client.readCompilation(config, id)).status).toBe("future-state");
    row = { ...build, events: [{ seq: 1, generation: 0, at_ms: 4, kind: "bad source!" }] };
    await expect(client.readCompilation(config, id)).rejects.toThrow();
  });
});
