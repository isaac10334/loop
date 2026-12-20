import { expect, test } from "bun:test";
import { createDocument } from "../document.js";
import { applyRoll, editNote, initialRoll, interpret } from "./domain.js";
import { beginInteraction } from "@loop-kit/ui";
import { at, change, defaults, hit, patchFor, personal, practice, replay, type Trace } from "./profile.js";
import { decodePreferences } from "./preferences.js";
import { indexNotes } from "./notes.js";

test("indexed viewport and transport agree with the full phrase after seeded accepted edits", () => {
  let state = initialRoll();
  let seed = 1729;
  const pick = (limit: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % limit;
  for (let i = 0; i < 120; i++) {
    const note = state.notes[pick(state.notes.length)];
    const start = 1 + pick(96) / 4;
    const length = (1 + pick((25 - start) * 4)) / 4;
    const command = i % 4 === 0 ? { type: "add" as const, note: { ...note, id: `new${i}`, start, length } }
      : i % 7 === 0 ? { type: "remove" as const, note } : editNote(note, { start, length });
    if (command) state = applyRoll(state, command).state;
    const index = indexNotes(state.notes);
    const left = 1 + pick(96) / 4, right = left + (1 + pick(16)) / 4;
    const expected = state.notes.filter(n => n.start < right && n.start + n.length > left);
    expect([...index.visible(left, right).keys()].sort()).toEqual(expected.map(n => n.id).sort());
    expect(index.visible(left, left).size).toBe(0);
    expect(index.starting(start)).toEqual(state.notes.filter(n => n.start === start));
    expect(index.find(note.id)).toBe(state.notes.find(n => n.id === note.id));
  }
});

test("compensate a resize without losing velocity; never rewind a new edit on the same field", async () => {
  const doc = createDocument(initialRoll(), applyRoll);
  const note = () => doc.state.notes[0];
  await doc.submit("A", editNote(note(), { length: 3 })!, 0);
  await doc.submit("B", editNote(note(), { velocity: 99 })!, 1);
  await doc.undo("A", 2);
  expect(note()).toMatchObject({ velocity: 99, length: 2 });
  await doc.submit("A", editNote(note(), { velocity: 77 })!, 3);
  await expect(doc.undo("B", 4)).rejects.toThrow("no longer matches");
  expect(doc.head).toBe(4);
  doc.dispose();
});

test("add/remove inverses preserve identity and reject changed contents", () => {
  const doc = initialRoll();
  const note = { ...doc.notes[0], id: "new" };
  const copy = applyRoll(doc, { type: "add", note });
  expect(applyRoll(copy.state, copy.inverse).state).toEqual(doc);
  expect(() => applyRoll(copy.state, { type: "remove", note: { ...note, velocity: 1 } })).toThrow();
  expect(() => applyRoll(copy.state, { type: "add", note })).toThrow();
  for (const patch of [{ length: NaN }, { velocity: 128 }, { pitch: 59 }, { start: 1.1 }, { start: 25 }])
    expect(() => applyRoll(doc, editNote(doc.notes[0], patch)!)).toThrow();
});

test("trial edits reuse real commands, local edge changes leave the body and the other user alone", () => {
  const note = initialRoll().notes[1];
  const a = personal("A"), b = personal("B");
  const edge = at(note, "A", "right", 10.75);
  const changed = change(a.profile, edge, { ...defaults, action: "resize", grab: 14 });
  expect(hit(a, "A", note, edge.position, 44).winner?.behavior.intent).toBe("velocity");
  expect(hit(changed, "A", note, edge.position, 44).winner?.behavior.intent).toBe("resize");
  expect(hit(changed, "A", note, 10, 44).winner?.behavior.intent).toBe("velocity");
  expect(hit(b, "B", note, edge.position, 44).winner?.behavior.intent).toBe("move");
  expect(practice(changed, note, edge, 44, -12, 44)).toBe("resize · 9 + 3 · v90");
  expect(note.length).toBe(2);
  expect(interpret(note, "trim", 12)).toMatchObject({ start: 10.75, length: 0.25 });
});

test("reopen validates the whole patch set and distinguishes inherit, disabled and shipped rules", () => {
  const note = initialRoll().notes[1];
  const target = at(note, "A", "body", 10);
  const inherit = patchFor({ ...defaults, scope: "region", action: "inherit" }, target);
  const disabled = patchFor({ ...defaults, action: "disabled" }, target);
  const decode = (...patches: unknown[]) => decodePreferences("A", JSON.stringify({ revision: 8, anchor: "Center", patches }));
  expect(decode().profile.resolve(target).winner?.behavior.intent).toBe("velocity");
  expect(decode(inherit).profile.resolve(target).winner?.behavior.intent).toBe("move");
  expect(decode(inherit, disabled).profile.resolve(target).status).toBe("disabled");
  for (const bad of [inherit, null, { ...disabled, scope: "pane", key: "B" }, { ...disabled, action: "erase" },
    { ...disabled, grab: 33 }, { ...disabled, threshold: 1.5 }, { ...disabled, step: 0 }, { ...disabled, part: "unknown" },
    { ...disabled, fine: 5 }, { ...disabled, command: "add" }]) expect(() => decode(inherit, bad)).toThrow();
  expect(() => decodePreferences("A", "{")).toThrow();
});

test("scratch replays ordered samples and live modifiers, not a synthetic final displacement", () => {
  const note = initialRoll().notes[1], profile = personal("B");
  const press = { generation: 6, pointerId: 1, head: 8, x: 20, y: 12, logical: 10, value: note.start };
  const choice = hit(profile, "B", note, press.logical, 44);
  if (choice.status !== "resolved") throw Error(choice.status);
  const { capture } = beginInteraction(choice, press);
  const trace: Trace = { actor: "B", note, profile, scale: 44, capture, samples: [
    { ...press, phase: "move", x: 24 },
    { ...press, phase: "release", logical: 10.75, modifiers: ["Alt"] },
  ] };
  expect(replay(trace, profile)).toBe("default/body → move · 9.75 + 2 · v90");
  expect(replay({ ...trace, samples: trace.samples.slice(1) }, profile)).toContain("cancelled · threshold");
  expect(replay({ ...trace, samples: trace.samples.slice(0, 1) }, profile)).toBe("Incomplete capture");
  expect(replay({ ...trace, samples: [], cancelled: "escape" }, profile)).toContain("cancelled · escape");
  expect(replay(trace, change(profile.profile, choice.target, { ...defaults, action: "disabled" }))).toBe("body: disabled");
  expect(note.start).toBe(9);
});
