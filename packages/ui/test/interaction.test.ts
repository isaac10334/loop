/** Headless fixtures: profiles and captures never apply the host's command. */
import { expect, test } from "bun:test";
import {
  beginInteraction,
  compileInteractionProfile,
  interactionPart,
  mergeInteractionProfiles,
  patchInteractionProfile,
  type InteractionBinding,
  type InteractionProfile,
  type InteractionTarget,
} from "../src/interaction/index.js";

const edge: InteractionBinding = {
  id: "edge", scope: { kind: "default" }, part: "right", trigger: "drag",
  behavior: { intent: "resize", thresholdPx: 3, grabPx: 8, step: 1, bypassModifier: "Alt" },
};
const body: InteractionBinding = {
  ...edge, id: "body", part: "body", behavior: { intent: "move" },
};
const region: InteractionBinding = {
  ...body, id: "region", scope: { kind: "region", lane: "l1", start: 9, end: 13 },
  behavior: { intent: "adjust", axis: "y", scale: -0.5, fineModifier: "Shift" },
};
const profile: InteractionProfile = { revision: "v1", bindings: [edge, body, region] };
const target: InteractionTarget = {
  object: "n1", pane: "a", editor: "notes", lane: "l1", position: 9, part: "body", trigger: "drag",
};
const press = { pointerId: 1, generation: 2, head: 7, value: 10, x: 100, y: 0, logical: 9 };
const release = { ...press, phase: "release" as const, x: 116, logical: 11 };
const move = { ...press, phase: "move" as const };

function start(part = "right", pane = target.pane) {
  const r = compileInteractionProfile(profile).resolve({ ...target, part, pane });
  if (r.status !== "resolved") throw Error(r.status);
  return beginInteraction(r, press);
}

test("press position, part and stable ID decide; inactive bindings recover when the anchor returns", () => {
  const { resolve } = compileInteractionProfile(profile);
  for (const [position, id] of [[8.99, "body"], [9, "region"], [12.99, "region"], [13, "body"]] as const)
    expect(resolve({ ...target, position }).winner?.id).toBe(id);
  expect(resolve({ ...target, lane: "l2" }).winner?.id).toBe("body");
  const custom = patchInteractionProfile(profile, {
    ...body, id: "local", scope: { kind: "object", id: "n1" },
  }, "v2");
  const personal = compileInteractionProfile(custom);
  expect(personal.resolve({ ...target, object: "duplicate" }).winner?.id).toBe("region");
  expect(personal.resolve({ ...target, pane: "moved" }).winner?.id).toBe("local");
  const hit = personal.resolve({ ...target, part: "right" });
  expect(hit.winner?.id).toBe("edge");
  expect(hit.contenders.find(c => c.binding.id === "local")?.reason).toBe("part");
  expect(resolve(target).winner?.id).toBe("region");
});

test("ordered fallbacks, disabled versus inherit, protected owners and unmatched triggers", () => {
  const bindings: InteractionBinding[] = [
    body,
    { ...body, id: "preset", scope: { kind: "preset" } },
    { ...body, id: "editor", scope: { kind: "editor", id: "notes" } },
    { ...body, id: "pane", scope: { kind: "pane", id: "a" } },
    region,
  ];
  let current: InteractionProfile = { revision: "0", bindings };
  for (const { id } of [...bindings].reverse()) {
    const { resolve } = compileInteractionProfile(current);
    expect(resolve(target).winner?.id).toBe(id);
    for (const owner of ["text", "ime", "modal", "recovery"] as const) {
      const result = resolve({ ...target, owner });
      expect(result.status).toBe("blocked");
      expect(result.contenders.every(c => c.reason === "owner")).toBe(true);
    }
    expect(resolve({ ...target, trigger: "key" }).status).toBe("unbound");
    const disabled = patchInteractionProfile(current, { id, behavior: "disabled" }, `off-${id}`);
    expect(compileInteractionProfile(disabled).resolve(target).status).toBe("disabled");
    current = patchInteractionProfile(disabled, { id, behavior: "inherit" }, `inherit-${id}`);
  }
  expect(compileInteractionProfile(current).resolve(target).status).toBe("unbound");
});

test("equal-scope conflicts are explicit regardless of input order", () => {
  const other = { ...region, id: "other", behavior: "disabled" as const };
  for (const bindings of [[body, other, region], [region, other, body]]) {
    const result = compileInteractionProfile({ revision: "a", bindings }).resolve(target);
    expect(result.status).toBe("conflict");
    expect(result.winner).toBeUndefined();
    expect(result.contenders.map(c => c.reason)).toEqual(["conflict", "conflict", "overridden"]);
  }
});

test("preset three-way update adopts independent edits and surfaces edit/delete collisions", () => {
  const local = patchInteractionProfile(profile, { id: "body", behavior: "disabled" }, "mine");
  const remote = patchInteractionProfile(profile, { id: "edge", behavior: { intent: "stretch" } }, "theirs");
  const merged = mergeInteractionProfiles(profile, local, remote, "new");
  expect(merged.conflicts).toEqual([]);
  expect(merged.profile.bindings.map(b => b.behavior)).toEqual([{ intent: "stretch" }, "disabled", region.behavior]);
  const deleted = { revision: "other", bindings: [edge] };
  const conflict = mergeInteractionProfiles(profile, local, deleted, "review");
  expect(conflict.conflicts).toEqual(["body"]);
  expect(conflict.profile.bindings).toEqual([edge, local.bindings[1]]);
});

test("12 px span keeps a body; threshold latches, zoom/scroll and live bypass use the press base", () => {
  expect([2, 6, 10].map(x => interactionPart(x, 12, 8))).toEqual(["left", "body", "right"]);
  expect(interactionPart(25, 32, 8)).toBe("right");
  const g = start();
  expect(g.sample({ ...move, x: 102, logical: 20 }).phase).toBe("pending");
  expect(g.sample({ ...move, x: 103, logical: 9.7 })).toMatchObject({ phase: "preview", value: 11 });
  expect(g.sample({ ...move, x: 102, logical: 9.1 }).phase).toBe("preview");
  expect(g.sample({ ...move, x: 102, logical: 13.25 }).value).toBe(14);
  const result = g.sample({ ...release, x: 102, logical: 13.25, modifiers: ["Alt"] });
  expect(result).toMatchObject({ phase: "propose", value: 14.25, capture: {
    target: { part: "right", position: 9 }, grabOffset: -1, base: press,
  } });
  expect(start().sample({ ...release, x: 102 })).toMatchObject({ phase: "cancelled", reason: "threshold" });
  expect(start().sample(release)).toMatchObject({ phase: "propose", value: 12 });
});

test("timeline replay at different zooms resolves the same span edit from presented coordinates", () => {
  const timeline = { ...target, editor: "timeline", object: "span", part: "right" };
  const r = compileInteractionProfile(profile).resolve(timeline);
  if (r.status !== "resolved") throw Error(r.status);
  for (const zoom of [1, 1.5, 2]) {
    const x = 90 * zoom;
    const g = beginInteraction(r, { ...press, x, logical: x / (10 * zoom) });
    const end = x + 20 * zoom;
    expect(g.sample({ ...release, x: end, logical: end / (10 * zoom) }))
      .toMatchObject({ phase: "propose", value: 12, capture: { target: timeline } });
  }
});

test("live fine adjustment stays on the captured behavior; profile changes take effect next press", () => {
  const behavior = { intent: "adjust", axis: "y" as const, scale: -0.5, fineModifier: "Shift" };
  const rule = { ...region, behavior };
  const before = compileInteractionProfile({ ...profile, bindings: [rule] });
  const decision = before.resolve(target);
  if (decision.status !== "resolved") throw Error(decision.status);
  const g = beginInteraction(decision, press);
  behavior.scale = -1;
  expect(g.sample({ ...move, y: -20, logical: 15 }).value).toBe(20);
  expect(g.sample({ ...release, y: -20, modifiers: ["Shift"] }).value).toBe(11);
  expect(before.resolve(target).winner?.behavior.scale).toBe(-0.5);
  expect(compileInteractionProfile({ revision: "v2", bindings: [rule] }).resolve(target).winner?.behavior.scale).toBe(-1);
});

test("stale release preserves immutable comparison data; foreign pointers cannot end capture", () => {
  const g = start();
  expect(g.sample({ ...release, pointerId: 42 }).phase).toBe("ignored");
  const end = { ...release, head: 8, modifiers: ["Alt"] };
  const result = g.sample(end);
  end.modifiers.length = 0;
  expect(result).toMatchObject({ phase: "stale", value: 12, head: 8,
    capture: { base: { head: 7 }, target: { object: "n1" }, revision: "v1", grabOffset: -1 },
    release: { x: 116, logical: 11, modifiers: ["Alt"] },
  });
  expect(g.sample(release).phase).toBe("ignored");
});

test("500 previews yield only one proposal; cancellation or replacement fences a late release", () => {
  const g = start();
  for (let i = 1; i <= 500; i++) {
    const sample = g.sample({ ...move, x: 103 + i, logical: 9 + i });
    if (sample.phase !== "preview" || sample.value !== 10 + i) throw Error(`unexpected sample ${i}`);
  }
  expect(g.sample(release).phase).toBe("propose");
  expect(g.cancel("blur").phase).toBe("ignored");
  expect(g.sample(release).phase).toBe("ignored");
  for (const reason of ["escape", "lost-capture", "removed", "blur", "revoked", "cancel"] as const) {
    const interrupted = start();
    interrupted.sample({ ...move, x: 105 });
    expect(interrupted.cancel(reason)).toMatchObject({ phase: "cancelled", reason });
    expect(interrupted.sample(release).phase).toBe("ignored");
  }
  const replaced = start();
  expect(replaced.sample({ ...release, generation: 3 })).toMatchObject({ phase: "cancelled", reason: "replaced" });
  expect(replaced.sample(release).phase).toBe("ignored");
});

test("reject malformed profiles, nonfinite coordinates and overflow before proposal", () => {
  expect(() => patchInteractionProfile(profile, { id: "missing", behavior: "inherit" }, "b")).toThrow();
  expect(() => compileInteractionProfile({ ...profile, bindings: [edge, edge] })).toThrow();
  for (const settings of [{ scale: NaN }, { step: 0 }, { grabPx: Infinity }, { thresholdPx: -1 }, { grant: true }])
    expect(() => patchInteractionProfile(profile, { id: "edge", behavior: { intent: "resize", ...settings } }, "b")).toThrow();
  expect(() => compileInteractionProfile(profile).resolve({ ...target, position: NaN })).toThrow();
  expect(() => interactionPart(Infinity, 12, 8)).toThrow();
  const g = start();
  expect(g.sample({ ...move, logical: NaN })).toMatchObject({ phase: "cancelled", reason: "invalid" });
  expect(g.sample(release).phase).toBe("ignored");
  const knob = start("body");
  expect(knob.sample({ ...release, y: Infinity }).phase).toBe("cancelled");
  const decision = compileInteractionProfile(profile).resolve({ ...target, part: "right" });
  if (decision.status !== "resolved") throw Error(decision.status);
  expect(() => beginInteraction(decision, { ...press, value: NaN })).toThrow();
  const large = beginInteraction(decision, { ...press, value: Number.MAX_VALUE });
  expect(large.sample({ ...release, logical: Number.MAX_VALUE }))
    .toMatchObject({ phase: "cancelled", reason: "invalid" });
});
