import { expect, test } from "bun:test";
import {
  h,
  RecordingSurface,
  semanticElements,
  validateFrame,
  validateLiveReadoutOptions,
  validateLiveReadoutPatch,
} from "../src/index.js";

const hours = h("range", { key: "hours", label: "Hours", min: 0, max: 24, step: 0.1, value: 6 });

test("range descriptions require finite ordered bounds, a positive step, an on-grid value and a label", () => {
  expect(semanticElements.get("range")?.accessibility.role).toBe("slider");
  const frame = { revision: 0, root: hours };
  expect(validateFrame(frame)).toEqual(frame);
  expect(validateFrame({ ...frame, root: { ...hours, min: -0.2, value: 0.3 } }).root.value).toBe(0.3);
  for (const patch of [
    { min: undefined }, { max: undefined }, { step: undefined }, { value: undefined },
    { min: 24 }, { max: -1 }, { step: 0 }, { step: -1 }, { max: Infinity },
    { value: NaN }, { value: -0.1 }, { value: 24.1 }, { value: 0.15 }, { value: "6" },
    { label: "  " }, { children: [h("text", { key: "child" })] },
  ]) expect(() => validateFrame({ ...frame, root: { ...hours, ...patch } })).toThrow();
  expect(() => validateFrame({ ...frame, root: h("text", { key: "text", min: 0 }) })).toThrow();
  expect(() => validateFrame({ ...frame, root: h("input", { key: "input", label: "Input", value: 6 }) })).toThrow();
});

test("range changes validate numbers against the current frame and step grid", async () => {
  const surface = new RecordingSurface();
  surface.render({ revision: 0, root: hours });
  const event = { revision: 0, sequence: 1, key: "hours", type: "change" as const };
  for (const value of [undefined, "6", false, NaN, Infinity, -1, 25, 0.15]) {
    expect(() => surface.event({ ...event, value })).toThrow("Invalid range event value");
  }
  surface.event({ ...event, value: 0.3 });
  expect(await surface.nextEvent()).toEqual({ ...event, value: 0.3 });
  surface.render({ revision: 1, root: { ...hours, max: 12, step: 2 } });
  expect(() => surface.event({ ...event, sequence: 2, value: 10 })).toThrow("Stale");
  expect(() => surface.event({ ...event, revision: 1, sequence: 2, value: 11 })).toThrow("Invalid range event value");
  surface.render({ revision: 2, root: { ...hours, disabled: true } });
  expect(() => surface.event({ ...event, revision: 2, sequence: 2, value: 12 })).toThrow("Invalid UI event target");
  surface.dispose();
});
test("keyed updates and events are validated independently of a renderer", async () => {
  const surface = new RecordingSurface();
  surface.render({ revision: 0, root: h("button", { key: "run", label: "Run" }) });
  surface.event({ revision: 0, sequence: 1, key: "run", type: "activate" });
  expect((await surface.nextEvent())!.key).toBe("run");
  expect(() => surface.event({ revision: 0, sequence: 1, key: "run", type: "activate" })).toThrow("Stale");
  expect(() => surface.render({ revision: 2, root: h("text", { key: "text" }) })).toThrow("Stale");
  expect(() => surface.render({ revision: 1, root: h("column", { key: "root" }, h("text", { key: "same" }), h("text", { key: "same" })) })).toThrow("unique");
  const pending = surface.nextEvent(); surface.dispose(); expect(await pending).toBeUndefined();
});

test("live readout patches and options enforce plain data, bounds and rate limits", () => {
  expect(validateLiveReadoutPatch({ key: "fps", text: "120.0", label: "Frames per second" })).toEqual({
    key: "fps",
    text: "120.0",
    label: "Frames per second",
  });
  let getterTouched = false;
  expect(() =>
    validateLiveReadoutPatch({
      key: "fps",
      get text() {
        getterTouched = true;
        return "60";
      },
    }),
  ).toThrow();
  expect(getterTouched).toBe(false);
  for (const bad of [
    null,
    [],
    { key: "bad key!", text: "1" },
    { key: "fps", text: "x".repeat(1025) },
    { key: "fps", text: "1", label: "l".repeat(257) },
    { key: "fps", text: "1", html: "<b>nope</b>" },
  ]) {
    expect(() => validateLiveReadoutPatch(bad)).toThrow();
  }
  expect(validateLiveReadoutOptions()).toEqual({
    maxHz: 60,
    reducedMotionMaxHz: 4,
    live: "off",
    maxKeys: 64,
  });
  expect(validateLiveReadoutOptions({ maxHz: 240, reducedMotionMaxHz: 10, live: "polite", maxKeys: 128 })).toEqual({
    maxHz: 240,
    reducedMotionMaxHz: 10,
    live: "polite",
    maxKeys: 128,
  });
  for (const bad of [
    { maxHz: 0 },
    { maxHz: 241 },
    { maxHz: Number.NaN },
    { reducedMotionMaxHz: 0 },
    { reducedMotionMaxHz: 31 },
    { live: "assertive" as "polite" },
    { maxKeys: 0 },
    { maxKeys: 257 },
    { unknown: true } as Record<string, unknown>,
  ]) {
    expect(() => validateLiveReadoutOptions(bad)).toThrow();
  }
});
