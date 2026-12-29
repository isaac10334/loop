import { expect, test } from "bun:test";
import { createDocumentOwner } from "../src/index.js";

const signal = new AbortController().signal;
const create = () => createDocumentOwner({ source: "seed", authorize: () => true });
const bounds = () => ({ principal: "author", epoch: "e1", read: true, write: true, depth: 2, expiresAt: performance.now() + 60_000 });

test("nested authority cannot amplify, cross owners or survive generation replacement", async () => {
  const owner = create(), other = create(), scope = bounds();
  try {
    const root = owner.issueBound(scope);
    const reader = { ...scope, principal: "reader", write: false, depth: 1, expiresAt: scope.expiresAt - 1 };
    const parent = owner.delegate(root, reader);
    const leaf = owner.delegate(parent, { ...reader, depth: 0 });
    expect((await owner.read(leaf, signal)).source).toBe("seed");
    await expect(owner.write(leaf, "0", "bad", signal)).rejects.toThrow("denied");
    expect(() => owner.delegate(parent, { ...reader, depth: 0, write: true })).toThrow("denied");
    expect(() => owner.delegate(parent, { ...reader, depth: 0, expiresAt: scope.expiresAt })).toThrow("denied");
    expect(() => owner.delegate(parent, { ...reader, depth: 0, epoch: "e2" })).toThrow("denied");
    expect(() => owner.delegate(parent, reader)).toThrow("denied");
    expect(() => owner.delegate(leaf, { ...reader, depth: 0 })).toThrow("denied");
    expect(() => other.delegate(root, reader)).toThrow("denied");
    expect(() => owner.delegate({ ...root }, reader)).toThrow("denied");
    await expect(owner.read(structuredClone(leaf), signal)).rejects.toThrow("denied");
    await expect(other.read(leaf, signal)).rejects.toThrow("denied");
    owner.advanceGeneration();
    expect(() => owner.delegate(root, reader)).toThrow("revoked");
    await expect(owner.read(leaf, signal)).rejects.toThrow("revoked");
    expect(owner.inspect().liveGrants).toBe(0);
  } finally { owner.dispose(); other.dispose(); }
});

test("invalid and stale roots cannot delegate, including after expiry during work", async () => {
  const owner = createDocumentOwner({
    source: "seed", authorize: () => true,
    beforeOperation: (_, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
  });
  try {
    const scope = bounds();
    for (const bad of [{ expiresAt: NaN }, { expiresAt: 0 }, { epoch: "" }, { depth: 33 }, { depth: -1 }, { depth: 0.5 }, { read: false }]) {
      expect(() => owner.issueBound({ ...scope, ...bad })).toThrow("denied");
    }
    const legacy = owner.issue({ principal: "a", read: true, write: true });
    expect(() => owner.delegate(legacy, scope)).toThrow("denied");
    const root = owner.issueBound(scope);
    const leaf = owner.delegate(root, { ...scope, depth: 0, expiresAt: performance.now() + 100 });
    await expect(owner.write(leaf, "0", "bad", signal)).rejects.toThrow("revoked");
    await expect(owner.read(leaf, signal)).rejects.toThrow("revoked");
    expect(owner.snapshot.revision).toBe("0");
    expect(owner.inspect().pendingOperations).toBe(0);
    expect(owner.inspect().liveGrants).toBe(2);
  } finally { owner.dispose(); }
});

test("ancestor policy is checked at commit and cannot re-enter to commit revoked work", async () => {
  for (const effect of ["deny", "revoke"]) {
    let resumed = false;
    const owner = createDocumentOwner({
      source: "seed",
      authorize(principal) {
        if (resumed && principal === "author") {
          if (effect === "deny") return false;
          owner.revoke(root);
        }
        return true;
      },
      async beforeOperation() { resumed = true; },
    });
    const scope = bounds();
    const root = owner.issueBound(scope);
    try {
      const leaf = owner.delegate(root, { ...scope, principal: "editor", depth: 0 });
      await expect(owner.write(leaf, "0", "bad", signal)).rejects.toThrow(effect === "deny" ? "denied" : "revoked");
      expect(owner.snapshot.revision).toBe("0");
    } finally { owner.dispose(); }
  }
});

test("replay shared document commit and parent revocation schedules", async () => {
  const schedules: { steps: string[]; revision: string; source: string }[] =
    await Bun.file(new URL("../../../conformance/semantic-document@0.1.0/grant-schedules.json", import.meta.url)).json();
  expect(schedules.length).toBeGreaterThanOrEqual(2);
  for (const { steps, revision, source } of schedules) {
    let release!: () => void;
    let hold = true;
    const owner = createDocumentOwner({
      source: "seed", authorize: () => true,
      async beforeOperation(_, signal) {
        if (!hold) return;
        hold = false;
        await new Promise<void>((resolve, reject) => {
          release = resolve;
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });
    const scope = bounds();
    const root = owner.issueBound(scope);
    const parent = owner.delegate(root, { ...scope, depth: 1 });
    const leaf = owner.delegate(parent, { ...scope, depth: 0 });
    const sibling = owner.delegate(root, { ...scope, depth: 0 });
    let pending!: Promise<unknown>;
    try {
      for (const step of steps) {
        switch (step) {
          case "begin":
            pending = owner.write(leaf, "0", "leaf", signal);
            expect(owner.inspect().pendingOperations).toBe(1);
            break;
          case "commit": release(); await pending; break;
          case "revoke":
            owner.revoke(parent);
            expect(owner.inspect().liveGrants).toBe(2);
            break;
          case "denied": await expect(pending).rejects.toThrow("revoked"); break;
          case "sibling": await owner.write(sibling, "0", "sibling", signal); break;
          default: throw new Error("Unknown grant schedule step " + step);
        }
      }
      await expect(owner.read(leaf, signal)).rejects.toThrow("revoked");
      expect(await owner.read(root, signal)).toEqual({ revision, source });
    } finally { owner.dispose(); }
    expect(owner.inspect()).toMatchObject({ liveGrants: 0, pendingOperations: 0 });
  }
});
