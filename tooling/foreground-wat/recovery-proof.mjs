/** Crash a separate writer without unwinding the transaction or closing SQLite. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, pin, promote, seconds } from "./recovery.mjs";

const root = mkdtempSync(join(tmpdir(), "loop-recovery-"));
const path = join(root, "journal.sqlite");
const log = join(root, "effects");
const effect = (...args) => appendFileSync(log, JSON.stringify(args) + "\n");
const events = () => readFileSync(log, "utf8").trim().split("\n");
const denied = new Set();
const allowed = (slot, binding) => !denied.has(slot + "/" + binding);
const audit = "host/fork/" + pin;

function writer(point) {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { open, promote } from ${JSON.stringify(new URL("./recovery.mjs", import.meta.url).href)};
    const db = open(process.argv[1]);
    const old = db.inspect("a");
    if (process.argv[3] === "recover") {
      await db.restore("a", () => true, () => { throw Error("Replayed effect"); });
      console.log(JSON.stringify(old));
      db.close();
    } else db.approve("a", old.generation, promote(old.payload), process.argv[2],
      (slot, binding) => slot === "a" && binding === "double-ms")(phase => {
        if (phase === process.argv[3]) process.exit(73);
      });
  `, path, audit, point], { env: {}, windowsHide: true, timeout: 10000, encoding: "utf8" });
  assert.equal(child.status, point === "recover" ? 0 : 73, child.error?.message ?? child.stderr);
  if (point === "recover") return JSON.parse(child.stdout);
}

const peer = open(path);
let host = open(path);
function restart() {
  host.close();
  host = open(path);
}
try {
  host.approve("a", 0, seconds(4294968), "host/start", allowed)();
  host.approve("b", 0, seconds(11), "host/start", allowed)();
  const first = host.inspect("a");
  const other = host.inspect("b");
  const run = await host.restore("a", allowed, effect);
  const sibling = await peer.restore("b", allowed, effect);
  assert.equal(sibling(), 22);
  assert.throws(() => promote(first.payload), WebAssembly.RuntimeError);
  assert.throws(() => promote(first.payload, new Uint8Array()), /Wrong migrator/);
  assert.deepEqual(host.inspect("a"), first);
  assert.equal(run(), 8589936);

  host.approve("a", 1, seconds(21), "host/checkpoint", allowed)();
  const old = host.inspect("a");
  const next = promote(old.payload);
  assert.deepEqual(next.state, { milliseconds: 21000 });
  assert.notEqual(next.definition, old.payload.definition);
  assert.throws(() => promote(next), /Expected v1/);
  assert.throws(() => host.approve("a", 2, { ...next, handle: run }, audit, allowed), /Invalid snapshot/);
  assert.throws(() => host.approve("a", 2, { ...next, state: old.payload.state }, audit, allowed), /Invalid snapshot/);
  const refused = host.approve("a", 2, next, audit, allowed);
  denied.add("a/double-ms");
  assert.throws(refused, /Revoked/);
  denied.clear();
  assert.throws(refused, /Spent approval/);
  const stale = peer.approve("a", 2, next, audit, allowed);
  const previous = await peer.restore("a", allowed, effect);
  assert.equal(previous(), 42);
  const before = events();

  writer("before");
  assert.deepEqual(writer("recover"), old);
  restart();
  assert.deepEqual(host.inspect("a"), old);
  assert.deepEqual(events(), before);
  assert.equal((await host.restore("a", allowed, effect))(), 42);
  writer("after");
  assert.throws(stale, /Stale writer/);
  assert.throws(previous, /Revoked/);
  assert.equal(sibling(), 22);
  restart();
  const selected = { slot: "a", generation: 3, payload: next, audit };
  assert.deepEqual(writer("recover"), selected);
  assert.deepEqual(host.inspect("a"), selected);
  assert.deepEqual(host.inspect("b"), other);
  denied.add("a/double-ms");
  await assert.rejects(host.restore("a", allowed, effect), /Revoked/);
  denied.clear();
  const active = await host.restore("a", allowed, effect);
  assert.deepEqual(events(), [...before, '["a","double-seconds",21]', '["b","double-seconds",11]']);
  assert.equal(active(), 42002);
  denied.add("a/double-ms");
  assert.throws(active, /Revoked/);

  // Trusted rescue never starts the failed candidate or calls its provider.
  const late = peer.approve("a", 3, next, audit, allowed);
  host.approve("a", 3, null, "host/disable", allowed)();
  await assert.rejects(host.restore("a", allowed, effect), /Disabled/);
  restart();
  assert.equal(host.inspect("a").payload, null);
  const saved = host.saved("a", 2);
  denied.add("a/double-seconds");
  assert.throws(host.approve("a", 4, saved, "host/rollback/2", allowed), /Revoked/);
  denied.delete("a/double-seconds");
  host.approve("a", 4, saved, "host/rollback/2", allowed)();
  restart();
  assert.deepEqual(host.inspect("a"), { ...old, generation: 5, audit: "host/rollback/2" });
  denied.clear();
  assert.throws(late, /Stale writer/);
  assert.equal(events().length, before.length + 3);
  assert.equal((await host.restore("a", allowed, effect))(), 42);
  assert.deepEqual(host.inspect("b"), other);
  assert.equal(sibling(), 22);
  assert.equal((await host.restore("b", allowed, effect))(), 22);
  console.log(JSON.stringify({ generation: 5, audit, effects: events().length }));
} finally {
  host.close();
  peer.close();
  rmSync(root, { recursive: true, force: true });
}
