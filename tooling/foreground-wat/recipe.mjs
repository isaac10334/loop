/** Fixed local recipe. Only straight-line i32 expressions enter the generated module. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { componentEmbed, componentNew, componentWit, parse } from "@bytecodealliance/jco";
import { createBuildRecipe } from "@loop-kit/workspace";

export const digest = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const witSource = "package local:plugin; world plugin { export invoke-v1: func(request: list<u8>) -> list<u8>; }";
const compiler = new URL("../obj/", import.meta.resolve("@bytecodealliance/jco"));
const inputs = [import.meta.url, ...["wasm-tools.js", "wasm-tools.core.wasm", "wasm-tools.core2.wasm"]
  .map(file => new URL(file, compiler))];
export const recipe = await createBuildRecipe({
  task: "inline-i32-wat", outputs: ["plugin.wasm"],
  toolchain: digest(JSON.stringify(await Promise.all(inputs.map(async url => digest(await readFile(new URL(url))))))),
});

export async function compile(text) {
  if (/\bimport\b/.test(text)) throw Error("imports forbidden");
  const words = text.trim().split(/\s+/);
  if (words.length > 64) throw Error("token quota");
  for (let i = 0; i < words.length; i++) {
    if (words[i] === "i32.const" && /^-?[0-9]{1,10}$/.test(words[i + 1] ?? "")) {
      i++;
    } else if (!["i32.add", "i32.sub", "i32.mul"].includes(words[i])) {
      throw Error("expected i32.const with decimal operand or i32.add/sub/mul");
    }
  }
  // Separate function keeps wrapper operands off the draft's stack.
  const wat = `(module
    (memory (export "cm32p2_memory") 1 1)
    (func $value (result i32) ${words.join(" ")})
    (func (export "cm32p2_realloc") (param i32 i32 i32 i32) (result i32)
      local.get 3 i32.const 65504 i32.gt_u if unreachable end i32.const 32)
    (func (export "cm32p2||invoke-v1") (param i32 i32) (result i32)
      i32.const 16 call $value i32.store
      i32.const 0 i32.const 16 i32.store
      i32.const 4 i32.const 4 i32.store
      i32.const 0))`;
  let binary;
  try { binary = await parse(wat); } catch { throw Error("invalid i32 literal"); }
  if (!WebAssembly.validate(binary)) throw Error("expression must produce one i32 without stack underflow");
  const bytes = await componentNew(await componentEmbed({ binary, witSource }));
  if (bytes.length > 4096) throw Error("output quota");
  const world = await componentWit(bytes);
  if (world.includes("import ") || !world.includes("export invoke-v1: func(request: list<u8>) -> list<u8>;")) {
    throw Error("unexpected component interface");
  }
  return bytes;
}
