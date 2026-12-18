import { expect, test } from "bun:test";
import { RecordingSurface, type UiEvent, type UiNode } from "@loop-kit/ui";
import { rosette } from "./art.js";
import { labMarkup, programs, type Example } from "./markup.js";
import { createRelay, tide } from "./relay.js";
import { createSession } from "./session.js";
import { createPlotter, parseDial, type Plates } from "./transform.js";
import { plateMemory } from "./memory.js";

function find(node: UiNode, key: string): UiNode | undefined {
  if (node.key === key) return node;
  for (const child of node.children ?? []) {
    const match = find(child, key);
    if (match) return match;
  }
}

async function headless(example: Example, saved?: Plates) {
  const session = await createSession(example, saved);
  const surface = new RecordingSurface();
  let revision = 0;
  let sequence = 0;
  surface.render({ revision, root: session.controls() });
  return {
    get state() { return session.state; },
    read(key: string) { return find(surface.frame!.root, key); },
    async send(key: string, value?: UiEvent["value"]) {
      const event: UiEvent = { key, value, revision, sequence: ++sequence, type: value === undefined ? "activate" : "change" };
      surface.event(event);
      await session.dispatch((await surface.nextEvent())!);
      surface.render({ revision: ++revision, root: session.controls() });
    },
    dispose() { surface.dispose(); session.dispose(); },
  };
}

test("replay preserves the recorded input and checks each receiver's grant every time", () => {
  const relay = createRelay();
  const original = relay.replay();
  expect(original.map(reading => reading.cm)).toEqual([...tide]);
  expect(relay.replay()).toEqual(original);
  const retained = relay.south.received;
  relay.south.revoke();
  const replay = relay.replay();
  expect(replay).toEqual(original.map(reading => ({ ...reading, south: false })));
  expect(relay.north.total).toBe(36);
  expect(relay.south.total).toBe(24);
  expect(relay.south.received).toEqual(retained);
  relay.dispose();
  expect(relay.send()).toMatchObject({ north: false, south: false });
});

test("revoke, replay, inspect and reset issue no new rights on the old session", async () => {
  const lab = await headless("relay");
  const initial = lab.state;
  if (initial.example !== "relay") throw Error("wrong example");
  expect(initial.stream).toBeUndefined();
  await expect(lab.send("replay")).rejects.toThrow("Invalid UI event target");
  await lab.send("grant");
  if (!initial.stream) throw Error("expected explicit grants");
  await lab.send("revoke");
  await expect(lab.send("grant")).rejects.toThrow("Invalid UI event target");
  await expect(lab.send("revoke")).rejects.toThrow("Invalid UI event target");
  await lab.send("replay");
  expect(initial.stream.north.total).toBe(18);
  expect(initial.stream.south.total).toBe(6);
  expect(lab.read("status")?.text).toContain("12 deliveries denied");
  await lab.send("hour", 3);
  expect(lab.read("reading")?.text).toContain("126 cm · South denied");
  await lab.send("send");
  expect(lab.read("reading")?.text).toContain("00:00 · 39 cm");
  await lab.send("reset");
  expect(initial.stream.north.listening).toBe(false);
  expect(initial.stream.south.listening).toBe(false);
  expect(lab.read("revoke")).toBeUndefined();
  expect(lab.read("grant")?.disabled).toBe(false);
  await lab.send("grant");
  expect(initial.stream.south.listening).toBe(false);
  const next = lab.state;
  if (next.example !== "relay" || !next.stream) throw Error("missing new grant");
  lab.dispose();
  expect(next.stream.south.listening).toBe(false);
});

test("typed input refuses non-integers, extra fields and out-of-bounds values without changing the plate", async () => {
  const plotter = createPlotter();
  for (const value of ["{", "true", "[]", "null", "{}", '{"lobes":"5","twist":2}',
    '{"lobes":8.1,"twist":2}', '{"lobes":19,"twist":2}', '{"lobes":5,"twist":7}',
    '{"lobes":4,"twist":2,"extra":1}', '{"lobes":3,"twist":1e999}']) {
    expect(() => plotter.activate(value)).toThrow();
    expect(plotter.generation).toBe(1);
  }
  expect(parseDial('{"lobes":3,"twist":-6}')).toEqual({ lobes: 3, twist: -6 });
  expect(parseDial('{"lobes":18,"twist":6}')).toEqual({ lobes: 18, twist: 6 });
  plotter.dispose();
  await expect(plotter.activate('{"lobes":5,"twist":2}')).rejects.toThrow("E_GRANT_REVOKED");
});

test("activation requires a current validated draft, rollback redraws the same plate", async () => {
  const lab = await headless("transform");
  const { state } = lab;
  if (state.example !== "transform") throw Error("wrong example");
  const { plotter } = state;
  const initial = rosette(plotter.dial);
  await lab.send("validate");
  await lab.send("dial", '{"lobes":7,"twist":-4}');
  await expect(lab.send("activate")).rejects.toThrow("Invalid UI event target");
  await lab.send("validate");
  await lab.send("activate");
  const active = rosette(plotter.dial);
  expect(active).not.toBe(initial);
  expect(plotter.dial.lobes).toBe(7);
  await lab.send("malformed");
  expect(lab.read("status")?.text).toContain("Rejected");
  expect(lab.read("activate")?.disabled).toBe(true);
  expect(plotter.generation).toBe(2);
  expect(rosette(plotter.dial)).toBe(active);
  await lab.send("rollback");
  expect(rosette(plotter.dial)).toEqual(initial);
  expect(lab.read("rollback")?.disabled).toBe(true);
  lab.dispose();
});

test("a visit restores just the last two activated dials, not a draft or extra undo steps", async () => {
  const lab = await headless("transform");
  if (lab.state.example !== "transform") throw Error("wrong example");
  const previous = { lobes: 11, twist: 4 }, active = { lobes: 3, twist: -6 };
  for (const dial of [previous, active]) {
    await lab.send("dial", JSON.stringify(dial));
    await lab.send("validate");
    await lab.send("activate");
  }
  await lab.send("malformed");
  const saved = lab.state.plotter.plates;
  expect(saved).toEqual({ active, previous });
  lab.dispose();
  const rebound = await headless("transform", saved);
  expect(rebound.read("dial")?.value).toBe(JSON.stringify(active));
  await rebound.send("validate");
  expect(rebound.read("activate")?.disabled).toBe(true);
  await rebound.send("rollback");
  expect(rebound.read("dial")?.value).toBe(JSON.stringify(previous));
  expect(rebound.read("rollback")?.disabled).toBe(true);
  rebound.dispose();
});

test("plate memory isolates deployments and discards the entire record on invalid data", () => {
  const records = new Map<string, string>();
  const storage = () => ({ getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value), removeItem: (key: string) => records.delete(key) });
  const memory = plateMemory("/loop/", storage);
  const active = { lobes: 7, twist: -1 };
  memory.write({ active });
  expect(memory.read()).toEqual({ active });
  expect(plateMemory("/other/", storage).read()).toBeUndefined();
  const key = [...records.keys()][0]!;
  for (const bad of ["{", "[]", "null", "[[]]", "42", "[1,2,3]", " ".repeat(200),
    JSON.stringify([active, active, active]), JSON.stringify([active, { ...active, grant: true }]),
    JSON.stringify([{ lobes: "7", twist: -1 }]), JSON.stringify([active, { lobes: 1, twist: 0 }])]) {
    records.set(key, bad);
    expect(memory.read()).toBeUndefined();
    expect(records.has(key)).toBe(false);
  }
  memory.write({ active });
  const full = plateMemory("/loop/", () => ({ ...storage(), setItem() { throw Error("quota"); } }));
  full.write({ active });
  expect(full.note).toContain("unavailable");
  expect(memory.read()).toBeUndefined();
});

for (const example of ["relay", "transform"] as const) {
  test(`${example}: the same recorded inspector actions bind to this example's data`, async () => {
    const lab = await headless(example);
    expect(lab.read("inspect")?.label).toBe("Inspect I/O");
    await lab.send("inspect");
    expect(lab.read("details")?.text).toContain(example === "relay" ? "No grants" : "32 paths × 360 points");
    await lab.send("inspect");
    expect(lab.read("details")).toBeUndefined();
    await lab.send("reset");
    lab.dispose();
  });

  test(`${example}: static fallback contains runnable source, local limits and a prefixed destination`, async () => {
    const page = labMarkup(example);
    expect(page).toContain(`href="../marketplace/?example=${example}"`);
    expect(page).toContain("bun add @loop-kit/host@0.1.2");
    expect(page).toContain(`bun ${example}.ts`);
    expect(page).toContain("no Wasm build");
    expect(page).not.toContain("<script");
    expect(programs[example]).toStartWith(await Bun.file(new URL(`./${example}.ts`, import.meta.url)).text());
  });
}
