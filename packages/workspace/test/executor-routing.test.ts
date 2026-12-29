import { expect, test } from "bun:test";
import { contentDigest, createBuildRecipe, createSourceSnapshot, routeExecutors,
  type ExecutorOffer, type ExecutorPolicy, type ExecutorRequirements } from "../src/index.js";

const files = { "main.ts": 'import "./lib";', "lib.ts": 'import "./leaf";', "leaf.ts": "export {};",
  "bun.lock": "{}", ".build/config": "release" };

async function fixture() {
  const source = await createSourceSnapshot(files);
  const toolchain = await contentDigest("windows-bundler");
  const recipe = await createBuildRecipe({ toolchain, task: "bundle", outputs: ["out/app.js"] });
  const request = { recipe: recipe.digest, source: source.digest, targetProfile: "browser-js", idempotencyKey: "preview" };
  const compiler = { toolchain, targetProfile: request.targetProfile, sdk: "web-1", runtime: "es2022" };
  const task: ExecutorRequirements = { ...request, ...compiler, toolHost: "x86_64-pc-windows-msvc", bytes: 1024 };
  const local: ExecutorOffer = { id: "desk", version: 1, location: "local", host: task.toolHost,
    compiler, audience: "owner", cost: 2, freeBytes: 1024, available: true };
  const policy: ExecutorPolicy = { trusted: ["desk", "peer"], audiences: ["owner"], maxCost: 2 };
  return { request, compiler, task, local, policy };
}

test("a Windows-only tool can emit browser output, but neither platform substitutes for the other", async () => {
  const { request, compiler, task, local, policy } = await fixture();
  const preview = (offer: ExecutorOffer) => routeExecutors(request, task, policy, [offer]);
  expect(preview(local)).toEqual({ eligible: ["desk"], excluded: [] });
  const cases: [Partial<ExecutorOffer>, string][] = [
    [{ host: "aarch64-pc-windows-msvc" }, "tool-host"],
    [{ host: "x86_64-unknown-linux-gnu" }, "tool-host"],
    [{ host: "x86_64-unknown-plan9-gnu" }, "unknown-host"],
    [{ location: "browser", host: "browser" }, "tool-host"],
    [{ compiler: null }, "missing-compiler"],
    [{ compiler: { ...compiler, targetProfile: "x86_64-pc-windows-msvc" } }, "target"],
    [{ compiler: { ...compiler, sdk: "web-2" } }, "sdk"],
    [{ compiler: { ...compiler, runtime: "es2019" } }, "runtime"],
    [{ compiler: { ...compiler, toolchain: request.source } }, "toolchain"],
    [{ available: false }, "unavailable"],
    [{ id: "stranger" }, "untrusted"],
    [{ audience: "public" }, "source-audience"],
    [{ freeBytes: 1023 }, "quota"],
    [{ freeBytes: NaN }, "quota"],
    [{ cost: 3 }, "cost"],
    [{ cost: -1 }, "cost"],
    [{ version: 2 as 1 }, "unsupported-version"],
  ];
  for (const [change, reason] of cases) {
    const result = preview({ ...local, ...change });
    expect(result.eligible).toEqual([]);
    expect(result.excluded[0]!.reasons).toContain(reason);
  }
  const linux = { ...task, toolHost: "x86_64-unknown-linux-gnu" as const };
  const musl = { ...local, host: "x86_64-unknown-linux-musl" };
  expect(routeExecutors(request, linux, policy, [{ ...local, host: linux.toolHost }]).eligible).toEqual(["desk"]);
  expect(routeExecutors(request, linux, policy, [musl]).excluded[0]!.reasons).toContain("tool-host");
});

test("compare the actual request against the reviewed recipe, output and complete snapshot", async () => {
  const { request, compiler, task, local, policy } = await fixture();
  for (const path of ["bun.lock", ".build/config", "leaf.ts"] as const) {
    const changed = await createSourceSnapshot({ ...files, [path]: files[path] + "\n" });
    const result = routeExecutors({ ...request, source: changed.digest }, task, policy, [local]);
    expect(result).toEqual({ eligible: [], excluded: [{ id: "desk", reasons: ["source"] }] });
  }
  const changed = { ...request, recipe: request.source, targetProfile: "x86_64-pc-windows-msvc" };
  const reasons = routeExecutors(changed, task, policy, [local]).excluded[0]!.reasons;
  expect(reasons).toContain("recipe");
  expect(reasons).toContain("target");
  const targetProfile = "invented-target";
  const invalid = routeExecutors({ ...request, targetProfile }, { ...task, targetProfile }, policy,
    [{ ...local, compiler: { ...compiler, targetProfile } }]);
  expect(invalid.excluded[0]!.reasons).toContain("target");
});

test("a cheaper trusted peer never becomes an implicit fallback or changes disclosure policy", async () => {
  const { request, task, local, policy } = await fixture();
  const peer: ExecutorOffer = { ...local, id: "peer", location: "paired", audience: "team", cost: 0 };
  const allowed = { ...policy, audiences: ["owner", "team"] };
  const offline = { ...local, available: false };
  for (const paired of [undefined, "someone-else"]) {
    expect(routeExecutors(request, task, { ...allowed, paired }, [offline, peer])).toEqual({
      eligible: [], excluded: [{ id: "desk", reasons: ["unavailable"] }, { id: "peer", reasons: ["paired-not-requested"] }],
    });
  }
  expect(routeExecutors(request, task, { ...policy, paired: "peer" }, [peer]).excluded[0]!.reasons).toEqual(["source-audience"]);
  const selected = { ...allowed, paired: "peer" };
  expect(routeExecutors(request, task, selected, [local, peer]).eligible).toEqual(["peer", "desk"]);
  expect(routeExecutors(request, task, selected, [local, { ...peer, cost: 2 }]).eligible).toEqual(["desk", "peer"]);
  expect(routeExecutors(request, task, selected, [local, local]).eligible).toEqual([]);
  expect(routeExecutors(request, task, selected, [])).toEqual({ eligible: [], excluded: [] });
});
