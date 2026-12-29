import { expect, test } from "bun:test";
import { proveGuestWat } from "./foreground-component-proof";

test("borrowed WIT builder quarantines only verified current output", async () => {
  const proof = await proveGuestWat();
  const other = await proveGuestWat("i32.const 43");
  expect(other.diagnostic).toBe("built");
  expect(other.receipt.outputs["plugin.wasm"]).not.toBe(proof.receipt.outputs["plugin.wasm"]);
  const denied = await proveGuestWat('(import "wasi:sockets" "connect" (func))');
  expect(denied.diagnostic).toBe("imports forbidden");
  expect(denied.receipt).toBeUndefined();
}, 30_000);
