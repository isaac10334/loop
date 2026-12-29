/** Run both guests and their children under disposable local authority. */
import assert from "node:assert/strict";
import { createHost } from "@loop-kit/host";
import { createSourceSnapshot } from "@loop-kit/workspace";
import { author, planner } from "./author.mjs";
import { Builder } from "./builder.mjs";
import { Manager, PreviewBudget } from "./manager.mjs";

const guest = await planner(Manager);
const host = createHost();
const root = host.scope();
const budget = new PreviewBudget(2);
const sibling = new Manager(root.scope(), budget);
assert.equal(guest.preview(sibling, 99), false);
assert.equal(guest.preview(sibling, 1), true);
assert.equal(guest.propose(sibling, 0, 1, 1), false);
assert.equal(await sibling.completion, true);
for (const args of [[0, 0, 0], [0, 2, 1], [0, 1, 3], [0, 1, 0], [1, 1, 1]]) {
  assert.equal(guest.propose(sibling, ...args), false);
  assert.equal(sibling.review, undefined);
}
assert.equal(guest.propose(sibling, 0, 1, 1), true);
const refused = sibling.review;
assert.equal(sibling.decide(refused, false), false);
assert.throws(() => sibling.run(), /No active/);
assert.equal(guest.propose(sibling, 0, 1, 1), true);
const review = sibling.review;
// Trusted policy sees the complete immutable delta before committing.
assert.deepEqual(review, {
  generation: 0, artifact: refused.artifact, preview: 0,
  import: "sample:measure/scale@1.0.0", from: "substitute", to: "local-double", add: "scale.double",
});
console.error("Requested activation", JSON.stringify(review));
assert.equal(guest.propose(sibling, 0, 1, 1), false);
assert.equal(sibling.decide(refused, true), false);
assert.equal(sibling.decide({ ...review }, true), false);
assert.equal(sibling.decide(review, true), true);
assert.equal(sibling.decide(review, true), false);
const active = sibling.run();
assert.equal(active, 42);
assert.equal(sibling.generation, 1);

// Real LK-131 quarantine. No binding or grant is admissible for this world.
const expression = "i32.const 43";
const editor = { revision: 1, snapshot: await createSourceSnapshot({ "draft.wat": expression }) };
const builder = new Builder(editor);
const draftManager = new Manager(root.scope(), budget, { builder });
assert.equal(guest.preview(draftManager, 1), false);
assert.equal(guest.preview(draftManager, 2), false);
assert.equal((await author(Builder)).propose(builder, 1, expression), true);
assert.equal(await builder.completion, "built");
assert.equal(guest.preview(draftManager, 2), true);
assert.equal(await draftManager.completion, true);
assert.equal(guest.propose(draftManager, 0, 1, 1), false);
assert.equal(guest.propose(draftManager, 0, 0, 0), true);
const draft = draftManager.review;
assert.equal(draft.preview, 43);
assert.equal(draft.artifact, builder.inspect().receipt.outputs["plugin.wasm"]);
assert.equal(draftManager.decide(review, true), false);
assert.throws(() => draftManager.run(), /No active/);
draftManager.invalidate();
assert.equal(draftManager.decide(draft, true), false);
assert.equal(guest.propose(draftManager, 0, 0, 0), false);
assert.equal(guest.propose(draftManager, 1, 0, 0), true);
builder.revoke();
assert.equal(draftManager.decide(draftManager.review, true), false);
assert.throws(() => draftManager.run(), /No active/);

const parent = root.scope();
const publishing = Promise.withResolvers();
const resume = Promise.withResolvers();
const nested = new Manager(parent.scope(), budget, {
  beforePublish() { publishing.resolve(); return resume.promise; },
});
assert.equal(budget.remaining, 0);
assert.equal(guest.preview(nested, 1), false);
assert.equal(guest.stop(nested), false);
assert.equal(guest.remove(nested), false);
assert.equal(guest.stop(draftManager), true);
assert.equal(guest.remove(draftManager), true);
assert.equal(guest.preview(nested, 1), true);
const starting = nested.completion;
await publishing.promise;
const drained = parent.revoke();
assert.equal(guest.propose(nested, 0, 1, 1), false);
assert.equal(budget.remaining, 0);
resume.resolve();
assert.equal(await starting, false);
await drained;
assert.equal(nested.completion, undefined);
assert.equal(budget.remaining, 1);
assert.equal(guest.preview(nested, 1), false);
assert.equal(sibling.run(), 42);
const cancelled = new Manager(root.scope(), budget);
assert.equal(guest.preview(cancelled, 1), true);
const abandoned = cancelled.completion;
assert.equal(guest.remove(cancelled), true);
assert.equal(guest.preview(cancelled, 1), false);
assert.equal(budget.remaining, 0);
assert.equal(await abandoned, false);
assert.equal(budget.remaining, 1);
assert.equal(guest.preview(cancelled, 1), true);
cancelled.invalidate();
assert.equal(await cancelled.completion, false);
assert.equal(guest.remove(cancelled), true);
assert.equal(budget.remaining, 1);
assert.equal(guest.stop(sibling), true);
assert.throws(() => sibling.run(), /No active/);
assert.equal(guest.remove(sibling), true);
assert.equal(guest.preview(sibling, 1), true);
assert.equal(await sibling.completion, true);
assert.equal(guest.propose(sibling, 0, 1, 1), false);
assert.equal(guest.propose(sibling, 2, 1, 1), true);
const pending = sibling.review;
await root.revoke();
assert.equal(sibling.decide(pending, true), false);
assert.equal(guest.remove(sibling), false);
await host[Symbol.asyncDispose]();
assert.equal(budget.remaining, 2);
console.log(JSON.stringify({ review, active, draft, outstanding: 2 - budget.remaining }));
