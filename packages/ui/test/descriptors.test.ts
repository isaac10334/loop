import { expect, test } from "bun:test";
import {
  validateFrame,
  RecordingSurface,
  defineElement,
  createElementRegistry,
  validateIconRef,
} from "../src/index.js";

test("registry preserves stable IDs, typed extension schemas, slots and missing elements", () => {
  const badge = defineElement({
    id: "example:badge/v1",
    properties: { count: { type: "string", default: "0" } },
    children: { max: 0 },
    events: [],
    accessibility: { labelRequired: false, role: "status" },
  });
  const registry = createElementRegistry([badge.definition]);
  const frame = { revision: 0, root: badge.node("badge", { count: "3" }) };
  expect(validateFrame(frame, registry)).toEqual(frame);
  expect(() => validateFrame(frame)).toThrow("missing element");
  expect(() =>
    validateFrame(
      { revision: 0, root: { ...frame.root, properties: { count: true } } },
      registry,
    ),
  ).toThrow("property");
  expect(() =>
    validateFrame(
      {
        revision: 0,
        root: { ...frame.root, children: [{ key: "x", type: "text" }] },
      },
      registry,
    ),
  ).toThrow("children");
  expect(() =>
    createElementRegistry([badge.definition, badge.definition]),
  ).toThrow("duplicate");
  // @ts-expect-error extension property type is inferred
  badge.node("invalid", { count: 3 });
});

test("icons reject markup, paths, unknown fields and unlabeled images", () => {
  expect(
    validateIconRef({
      kind: "svg",
      assetId: "asset",
      path: "icons/run.svg",
      role: "image",
      label: "Run",
    }).kind,
  ).toBe("svg");
  for (const icon of [
    { kind: "svg", assetId: "a", path: "../x.svg" },
    { kind: "symbol", name: "Run", role: "image" },
    { kind: "provider", provider: "p", name: "n", url: "https://remote" },
  ])
    expect(() => validateIconRef(icon)).toThrow();
});

test("recording checks accessibility, event support and revision replay", async () => {
  const surface = new RecordingSurface();
  expect(() =>
    surface.render({ revision: 0, root: { key: "x", type: "button" } }),
  ).toThrow("labels");
  surface.render({
    revision: 0,
    root: {
      key: "x",
      type: "button",
      label: "Run",
      icon: { kind: "symbol", name: "Play" },
    },
  });
  surface.event({ revision: 0, sequence: 1, key: "x", type: "activate" });
  expect((await surface.nextEvent())?.key).toBe("x");
  expect(() =>
    surface.event({ revision: 0, sequence: 1, key: "x", type: "activate" }),
  ).toThrow("Stale");
  surface.dispose();
});
