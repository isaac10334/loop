import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createBuildRecipe,
  createChangeRequest,
  createSourceSnapshot,
  validateSourcePath,
} from "@loop-kit/workspace";
import { canonicalHostJson, resolveHostPlan } from "@loop-kit/host";

const vectors = JSON.parse(
  readFileSync(
    resolve(import.meta.dir, "../../workspace-and-plan@1.0/vectors.json"),
    "utf8",
  ),
);

const sha256Hex = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

describe("conformance workspace-and-plan@1.0 (TS + Rust parity)", () => {
  test("source snapshots, recipes, change requests, and HK1 host plan resolve deterministically", async () => {
    for (const v of vectors.sourceSnapshots) {
      for (const bad of v.invalidPaths) {
        expect(() => validateSourcePath(bad)).toThrow();
      }
      const snap = await createSourceSnapshot(v.files, v.dependencies);
      expect(snap.dependencies[0]?.assetId).toBe("tool:alpha");
      expect(snap.digest).toBe(v.expectedDigest);
    }

    for (const v of vectors.buildRecipes) {
      const recipe = await createBuildRecipe(v.spec);
      expect(recipe.outputs).toEqual(["dist/a.wasm", "dist/z.wasm"]);
      expect(recipe.digest).toBe(v.expectedDigest);
    }

    for (const v of vectors.changeRequests) {
      const base = await createSourceSnapshot(v.baseFiles, []);
      const next = await createSourceSnapshot(v.nextFiles, []);
      const req = await createChangeRequest(base, next, v.projection);
      expect(req.changes.map((c) => c.path)).toEqual([
        "packages/app/a.ts",
        "packages/app/b.ts",
      ]);
      expect(req.id).toBe(v.expectedId);
    }

    for (const v of vectors.hostPlans) {
      const plan = resolveHostPlan(v.config, v.inputs, sha256Hex);
      expect(plan.plugins.map((p) => p.key)).toEqual(v.expectedPluginOrder);
      expect(plan.planId).toBe(v.expectedPlanId);
      expect(canonicalHostJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    }
  });
});
