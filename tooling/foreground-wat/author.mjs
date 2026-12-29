/** Local-only guest fixture. Generate bindings only for the checked-in author. */
import { readFile } from "node:fs/promises";
import { componentEmbed, componentNew, parse, transpile } from "@bytecodealliance/jco";

export async function author(Builder) {
  const text = name => readFile(new URL("../fixtures/foreground-wat/" + name, import.meta.url), "utf8");
  const component = await componentNew(await componentEmbed({
    witSource: await text("author.wit"), binary: await parse(await text("author.wat")),
  }));
  const { files, imports } = await transpile(component, {
    name: "author", instantiation: "async", base64Cutoff: 0,
  });
  if (imports.length !== 1 || imports[0] !== "local:foreground/builds") throw Error("Unexpected guest imports");
  const { instantiate } = await import("data:text/javascript;base64," + Buffer.from(files["author.js"]).toString("base64"));
  return instantiate(name => WebAssembly.compile(files[name]), {
    "local:foreground/builds": { Builder },
  });
}
