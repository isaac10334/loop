/** Disposable schedules through the real Component, including late completions. */
import assert from "node:assert/strict";
import { createSourceSnapshot, verifySourceSnapshot } from "@loop-kit/workspace";
import { author } from "./author.mjs";
import { Builder } from "./builder.mjs";
import { digest, recipe } from "./recipe.mjs";

const { propose } = await author(Builder);
const expression = "i32.const 6 i32.const 7 i32.mul";
const snapshot = text => createSourceSnapshot({ "draft.wat": text });
const original = await snapshot(expression);
const replacement = await snapshot("i32.const 1");
const editor = { revision: 1, snapshot: original };
let now = 0;
const clock = () => now;
const withdrawn = new Builder(editor, clock);
withdrawn.revoke();
assert.equal(propose(withdrawn, 1, expression), false);
assert.equal(withdrawn.completion, undefined);
const grant = new Builder(editor, clock);
assert.equal(propose(grant, 0, expression), false);
assert.equal(propose(grant, 1, "i32.const 0"), false);
assert.equal(grant.completion, undefined);
assert.equal(propose(grant, 1, expression), true);
assert.equal(propose(grant, 1, expression), false);
assert.equal(await grant.completion, "built");
const { bytes, receipt } = grant.inspect();
assert.deepEqual(receipt, {
  source: original.digest, recipe: recipe.digest, toolchain: recipe.toolchain,
  targetProfile: "loop:cli/invoke-v1", outputs: { "plugin.wasm": digest(bytes) },
});
bytes.fill(0);
assert.equal(digest(grant.inspect().bytes), receipt.outputs["plugin.wasm"]);
assert.equal(propose(grant, 1, expression), false);
now += 30_000;
assert.equal(grant.inspect(), undefined);
assert.equal(propose(grant, 1, expression), false);

const diagnostics = [];
for (const [text, expected] of [
  ["x".repeat(513), "source quota"],
  ["i32.const 0 ".repeat(33), "token quota"],
  ['(import "wasi:filesystem/types" "open" (func))', "imports forbidden"],
  ['i32.const 1) (import "env" "fetch" (func))', "imports forbidden"],
  ["i32.const 9999999999", "invalid i32 literal"],
  ["i32.add", "expression must produce one i32 without stack underflow"],
  ["../build.sh", "expected i32.const with decimal operand or i32.add/sub/mul"],
]) {
  const draft = await snapshot(text);
  const view = { revision: 1, snapshot: draft };
  const handle = new Builder(view);
  assert.equal(propose(handle, 1, text), true);
  assert.equal(await handle.completion, expected);
  diagnostics.push(expected);
  assert.equal(handle.inspect(), undefined);
  assert.equal(view.snapshot, draft);
  await verifySourceSnapshot(draft);
  handle.revoke();
}

for (const reason of ["cancelled", "revoked", "expired", "stale", "digest mismatch"]) {
  const view = { ...editor };
  const pending = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const handle = new Builder(view, clock, async bytes => {
    pending.resolve();
    await resume.promise;
    if (reason === "digest mismatch") bytes[0] ^= 1;
    return bytes;
  });
  assert.equal(propose(handle, 1, expression), true);
  await pending.promise;
  assert.equal(handle.inspect(), undefined);
  if (reason === "cancelled") handle.cancel();
  if (reason === "revoked") handle.revoke();
  if (reason === "expired") now += 30_000;
  if (reason === "stale") Object.assign(view, { revision: 2, snapshot: replacement });
  resume.resolve();
  assert.equal(await handle.completion, reason);
  assert.equal(handle.inspect(), undefined);
  assert.equal(propose(handle, 1, expression), false);
  assert.equal(view.snapshot, reason === "stale" ? replacement : original);
  await verifySourceSnapshot(original);
  handle.revoke();
}
console.log(JSON.stringify({ receipt, diagnostics, lateResultsRejected: 5 }));
