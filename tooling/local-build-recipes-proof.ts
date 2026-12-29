/** Runnable acceptance for the two trusted-local recipes; requires pre-provisioned tools. */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSourceSnapshot } from "@loop-kit/workspace";
import { inspectLocalRecipes, localBuildProof, pinLocalTools, previewLocalRoute } from "./local-build-recipes.js";

async function prove(pins: unknown, rust: string, typescript: string) {
  const plans = await inspectLocalRecipes(pins);
  assert.equal(JSON.stringify(plans), JSON.stringify(await inspectLocalRecipes(JSON.parse(JSON.stringify(pins)))));
  const root = await mkdtemp(join(tmpdir(), "loop-local-recipes-"));
  try {
    const results = [];
    for (const plan of plans) {
      const { kind } = plan.manifest;
      const request = { source: plan.source.digest, recipe: plan.recipe.digest, targetProfile: plan.targetProfile,
        idempotencyKey: plan.source.digest };
      const events: string[] = [];
      const eventsObserver = (event: string) => { events.push(event); };
      const noTool = localBuildProof(plans, {}, root, eventsObserver);
      const offline = localBuildProof(plans, { [kind]: join(root, "not-provisioned") }, root, eventsObserver);
      await assert.rejects(noTool.provider.build(request, plan.source), /E_TOOL_MISSING/);
      await assert.rejects(offline.provider.build(request, plan.source), /E_TOOL_OFFLINE/);
      // A wrong executable at an approved path is not silently accepted (nor spawned).
      if (kind === "typescript") {
        const wrongTool = localBuildProof(plans, { typescript: rust }, root, eventsObserver);
        await assert.rejects(wrongTool.provider.build(request, plan.source), /E_TOOL_PIN_MISMATCH/);
        assert.equal(wrongTool.artifactCount(), 0);
      }
      const run = localBuildProof(plans, { rust, typescript }, root, eventsObserver);
      const unavailable = await createSourceSnapshot(plan.source.files,
        [{ repository: "proof/unavailable", assetId: "dependency", revision: plan.source.digest }]);
      await assert.rejects(run.provider.build({ ...request, source: unavailable.digest }, unavailable), /E_OFFLINE_INPUT/);
      await assert.rejects(run.provider.build({ ...request, recipe: plan.source.digest }, plan.source), /E_RECIPE_UNAPPROVED/);
      assert.deepEqual(events, []);
      assert.deepEqual(await readdir(root), []);
      assert.equal(noTool.artifactCount() + offline.artifactCount() + run.artifactCount(), 0);

      const controller = new AbortController();
      const abort = new Error("proof cancellation");
      const cancelled = localBuildProof(plans, { rust, typescript }, root, event => {
        events.push(event);
        if (event === "spawned") controller.abort(abort);
      });
      await assert.rejects(cancelled.provider.build(request, plan.source, AbortSignal.abort(abort)), error => error === abort);
      assert.deepEqual(events, []);
      await assert.rejects(cancelled.provider.build(request, plan.source, controller.signal), error => error === abort);
      assert.deepEqual(events.splice(0), ["spawned", "joined"]);
      assert.deepEqual(await readdir(root), [], "Cancelled build must clean staging before settling");
      assert.equal(cancelled.artifactCount(), 0);

      const receipt = await run.provider.build(request, plan.source);
      const artifact = receipt.outputs[plan.output]!;
      const bytes = run.readArtifact(artifact)!;
      assert.ok(bytes.length);
      assert.equal(artifact, `sha256:${createHash("sha256").update(bytes).digest("hex")}`);
      assert.deepEqual(receipt, { source: plan.source.digest, recipe: plan.recipe.digest, toolchain: plan.recipe.toolchain,
        targetProfile: plan.targetProfile, outputs: { [plan.output]: artifact } });
      if (kind === "rust") assert.match(new TextDecoder().decode(bytes), /define[^\n]+@proof_answer\(\)[\s\S]+ret i32 42/);
      else {
        const bundled = await import(`data:text/javascript;base64,${Buffer.from(bytes).toString("base64")}`);
        assert.equal(bundled.proofAnswer, 42);
      }
      const repeated = await run.provider.build({ ...request, idempotencyKey: "repeat" }, plan.source);
      assert.equal(JSON.stringify(repeated), JSON.stringify(receipt));
      assert.deepEqual(events, ["spawned", "joined", "spawned", "joined"]);
      assert.deepEqual(await readdir(root), []);
      assert.equal(run.artifactCount(), 1);
      results.push({ kind, receipt, receiptDigest: `sha256:${createHash("sha256").update(JSON.stringify(receipt)).digest("hex")}` });
    }
    return results;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [operation, ...args] = process.argv.slice(2);
  if (operation === "pin" && args.length === 2) {
    console.log(JSON.stringify(await pinLocalTools(args[0]!, args[1]!), null, 2));
  } else if (operation === "inspect" && args.length === 1) {
    console.log(JSON.stringify(await inspectLocalRecipes(JSON.parse(await readFile(args[0]!, "utf8"))), null, 2));
  } else if (operation === "routes" && args.length === 2) {
    const plans = await inspectLocalRecipes(JSON.parse(await readFile(args[0]!, "utf8")));
    const plan = plans.find(p => p.manifest.kind === "typescript")!;
    const { requirements, local, policy } = await previewLocalRoute(plan, args[1]!, tmpdir());
    const request = { source: plan.source.digest, recipe: plan.recipe.digest, targetProfile: plan.targetProfile,
      idempotencyKey: plan.source.digest };
    const browser = { ...local, id: "browser", location: "browser", host: "browser", compiler: null, freeBytes: 0 };
    const paired = { ...local, id: "paired", location: "paired", audience: "paired" };
    console.log(JSON.stringify({ request, requirements, policy, offers: [browser, local, paired] }));
  } else if (operation === "prove" && args.length === 3) {
    console.log(JSON.stringify(await prove(JSON.parse(await readFile(args[0]!, "utf8")), args[1]!, args[2]!), null, 2));
  } else {
    throw new Error("Usage: bun tooling/local-build-recipes-proof.ts pin <rustc> <bun> | inspect <pins.json> | routes <pins.json> <bun> | prove <pins.json> <rustc> <bun>");
  }
}
