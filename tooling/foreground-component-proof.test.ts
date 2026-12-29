import { expect, test } from "bun:test";
import { proveForkRecovery, proveGuestManagement, proveGuestWat } from "./foreground-component-proof";

test("borrowed WIT builder quarantines only verified current output", async () => {
  const proof = await proveGuestWat();
  const other = await proveGuestWat("i32.const 43");
  expect(other.diagnostic).toBe("built");
  expect(other.receipt.outputs["plugin.wasm"]).not.toBe(proof.receipt.outputs["plugin.wasm"]);
  const denied = await proveGuestWat('(import "wasi:sockets" "connect" (func))');
  expect(denied.diagnostic).toBe("imports forbidden");
  expect(denied.receipt).toBeUndefined();
}, 30_000);

test("borrowed manager previews, requests and joins only its own children", async () => {
  const proof = await proveGuestManagement();
  expect(proof.review).toMatchObject({ preview: 0, add: "scale.double", generation: 0 });
  expect(proof.active).toBe(42);
  expect(proof.draft.preview).toBe(43);
  expect(proof.outstanding).toBe(0);
}, 35_000);

test("one local fork survives interrupted promotion and offline rescue", async () => {
  const proof = await proveForkRecovery();
  expect(proof.generation).toBe(5);
  expect(proof.effects).toBe(9);
}, 35_000);
