import { expect, test } from "bun:test";
import { forkLayers, preset, proposal, refreshFork } from "./fork.js";
import { decodePreferences } from "./preferences.js";
import { exportControls, importControls } from "./transfer.js";
import { nextRevision, personal, rule } from "./profile.js";
import type { Pane } from "./view.js";

test("a saved profile at the revision boundary stays editable and reloadable", () => {
  const load = (revision: number) =>
    decodePreferences("A", JSON.stringify({ revision, anchor: "Center", patches: [] }));
  const view = load(Number.MAX_SAFE_INTEGER - 1);
  const revision = nextRevision(view.profile.profile);
  expect(revision).toBe(1);
  expect(load(revision).anchor).toBe("Center");
  expect(nextRevision(load(revision).profile.profile)).toBe(2);
});

test("reviewed refresh keeps local override and exposes conflict, with separate actors", () => {
  const local = { ...preset(1)[0], threshold: 12 };
  const patches = new Map([[rule(local).id, local]]);
  const fork = refreshFork({ version: 1, conflicts: [] }, patches);
  expect(fork).toEqual({ version: 2, conflicts: [rule(local).id] });
  expect(forkLayers(fork, patches).at(-1)?.threshold).toBe(12);
  expect(forkLayers(fork, new Map())[0].threshold).toBe(7);
  expect(refreshFork({ version: 1, conflicts: [] }, new Map()).conflicts).toEqual([]);
  const a = personal("A", forkLayers(fork, patches));
  const b = personal("B");
  expect(a.profile.bindings.find((x) => x.id === rule(local).id)?.behavior).toMatchObject({
    thresholdPx: 12,
  });
  expect(b.profile.bindings.find((x) => x.id === rule(local).id)).toBeUndefined();
});

test("offline format validates actor, size, fields, conflicts and legacy controls", () => {
  const local = { ...preset(1)[0], threshold: 12 };
  const prefs = decodePreferences(
    "A",
    JSON.stringify({
      revision: 2,
      anchor: "Center",
      patches: [local],
      fork: { version: 2, conflicts: [rule(local).id] },
    }),
  );
  const pane = { actor: "A", ...prefs } as Pane;
  const raw = exportControls(pane);
  expect(importControls(pane, raw).fork).toEqual(prefs.fork);
  expect(() => importControls({ ...pane, actor: "B" }, raw)).toThrow();
  expect(() => importControls(pane, " ".repeat(65537))).toThrow();
  expect(() => importControls(pane, raw.replace('"format":', '"extra": 1, "format":'))).toThrow();
  expect(() =>
    decodePreferences(
      "A",
      JSON.stringify({
        revision: 1,
        anchor: "Pointer",
        patches: [],
        fork: { version: 2, conflicts: [rule(local).id] },
      }),
    ),
  ).toThrow();
  expect(
    decodePreferences("A", JSON.stringify({ revision: 1, anchor: "Pointer", patches: [] })).fork,
  ).toBeUndefined();
});

test("compact full-size controls stay undoable; multibyte and oversized inputs fail closed", () => {
  const pane = { actor: "A" } as Pane;
  const text = (n: number, fill: string) =>
    JSON.stringify({
      actor: "A",
      format: "loop.roll.personal-profile.v1",
      anchor: "Center",
      patches: Array.from({ length: n }, (_, i) => ({
        ...preset(1)[0],
        scope: "object",
        key: String(i).padStart(128, fill),
      })),
    });
  Object.assign(pane, importControls(pane, text(256, "x")));
  const raw = exportControls(pane);
  expect(new TextEncoder().encode(raw).length).toBeLessThanOrEqual(65536);
  expect(importControls(pane, raw).patches.size).toBe(256);
  expect(() => importControls(pane, text(257, "x"))).toThrow();
  expect(() => importControls(pane, text(256, "界"))).toThrow();
});

test("typed proposal recognizes only the bounded deterministic grammar", () => {
  expect(proposal("Set drag threshold to 7 pixels")).toBe(7);
  for (const text of [
    "set drag threshold to 0 pixels",
    "set drag threshold to 25 pixels",
    "set drag threshold to 7px",
    "set drag threshold to 7 pixels now",
    "set drag threshold to 1.5 pixels",
  ])
    expect(proposal(text)).toBeUndefined();
});
