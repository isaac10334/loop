import { expect, test } from "bun:test";
import { createBuildRecipe, createPinnedBuildProvider, createSourceSnapshot, verifyBuildRecipe,
  type BuildReceipt, type Digest, type PinnedBuildPorts } from "../src/index.js";

const toolchain = `sha256:${"1".repeat(64)}` as Digest;
const artifact = `sha256:${"2".repeat(64)}` as Digest;
const spec = { toolchain, task: "component", outputs: ["out/plugin.wasm"] };

async function fixture() {
  const recipe = await createBuildRecipe(spec);
  const source = await createSourceSnapshot({ "plugin.ts": "export const version = 1;" });
  const request = { source: source.digest, recipe: recipe.digest, targetProfile: "preview", idempotencyKey: "build-1" };
  const receipt: BuildReceipt = { source: request.source, recipe: request.recipe, targetProfile: request.targetProfile,
    toolchain, outputs: { "out/plugin.wasm": artifact } };
  return { recipe, source, request, receipt };
}

test("literal recipes pin task, toolchain and canonical output paths", async () => {
  const a = await createBuildRecipe({ ...spec, outputs: ["out/z.wasm", "out/a.wasm"] });
  const b = await createBuildRecipe({ outputs: [...a.outputs].reverse(), task: spec.task, toolchain });
  expect(a).toEqual(b);
  expect(a.digest).toBe("sha256:244dda9ec020921c2d5d720f9de17d9733b0e0fe45661d9abf715f12ca5ce84f");
  expect(Object.isFrozen(a.outputs)).toBe(true);
  expect(await verifyBuildRecipe(JSON.parse(JSON.stringify(a)))).toEqual(a);
  await expect(verifyBuildRecipe({ ...a, task: "different" })).rejects.toThrow("digest mismatch");
  await expect(verifyBuildRecipe({ ...a, executable: "/bin/sh" })).rejects.toThrow("fields");
  for (const outputs of [["../x"], ["A.wasm", "a.wasm"], ["Out", "out/a.wasm"], []]) {
    await expect(createBuildRecipe({ ...spec, outputs })).rejects.toThrow();
  }
});

test("existing BuildProvider receives only the requested source and recipe and pins its receipt", async () => {
  const { source, recipe, request, receipt } = await fixture();
  const outputMap = { ...receipt.outputs };
  const provider = createPinnedBuildProvider({
    async resolveRecipe(digest) { expect(digest).toBe(recipe.digest); return JSON.parse(JSON.stringify(recipe)); },
    async execute(actual, snapshot, descriptor) {
      expect(actual).toEqual(request);
      expect(snapshot.digest).toBe(source.digest);
      expect(descriptor).toEqual(recipe);
      expect(Object.isFrozen(descriptor)).toBe(true);
      return { ...receipt, outputs: outputMap };
    },
  });
  const published = await provider.build(request, source);
  outputMap["out/plugin.wasm"] = toolchain;
  expect(published).toEqual(receipt);
  expect(Object.isFrozen(published.outputs)).toBe(true);
});

test("rejects substituted recipes before execution and invalid or cancelled receipts after execution", async () => {
  const { source, recipe, request, receipt } = await fixture();
  const other = await createBuildRecipe({ ...spec, task: "different" });
  let executions = 0;
  const execute: PinnedBuildPorts["execute"] = async () => { executions++; return receipt; };
  await expect(createPinnedBuildProvider({ async resolveRecipe() { return other; }, execute }).build(request, source))
    .rejects.toThrow("request pin");
  await expect(createPinnedBuildProvider({ async resolveRecipe() { return recipe; }, execute }).build({ ...request, source: artifact }, source))
    .rejects.toThrow("source mismatch");
  const controller = new AbortController();
  await expect(createPinnedBuildProvider({ async resolveRecipe() { controller.abort(Error("cancelled")); return recipe; }, execute })
    .build(request, source, controller.signal)).rejects.toThrow("cancelled");
  expect(executions).toBe(0);
  for (const bad of [{ ...receipt, toolchain: artifact }, { ...receipt, outputs: { "out/other.wasm": artifact } }]) {
    await expect(createPinnedBuildProvider({ async resolveRecipe() { return recipe; }, async execute() { return bad; } }).build(request, source))
      .rejects.toThrow("receipt");
  }
  const late = new AbortController();
  await expect(createPinnedBuildProvider({ async resolveRecipe() { return recipe; }, async execute() { late.abort(Error("late receipt")); return receipt; } })
    .build(request, source, late.signal)).rejects.toThrow("late receipt");
});
