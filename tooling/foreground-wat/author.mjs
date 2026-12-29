/** Only fixed local guests. Never transpile caller-supplied modules here. */
import { readFile } from "node:fs/promises";
import { componentEmbed, componentNew, parse, transpile } from "@bytecodealliance/jco";

export const author = Builder => guest("author", "local:foreground/builds", { Builder });
export const planner = Manager => guest("planner", "local:foreground/management", { Manager });

async function guest(name, api, resources) {
  const text = ext => readFile(new URL("../fixtures/foreground-wat/" + name + ext, import.meta.url), "utf8");
  const component = await componentNew(await componentEmbed({
    witSource: await text(".wit"), binary: await parse(await text(".wat")),
  }));
  return instantiateLocal(component, { [api]: resources });
}

export async function instantiateLocal(component, bindings) {
  const { files, imports } = await transpile(component, {
    name: "local", instantiation: "async", base64Cutoff: 0,
  });
  if (imports.length !== Object.keys(bindings).length || imports.some(key => !Object.hasOwn(bindings, key))) {
    throw Error("Unexpected guest imports");
  }
  const { instantiate } = await import("data:text/javascript;base64," + Buffer.from(files["local.js"]).toString("base64"));
  return instantiate(name => WebAssembly.compile(files[name]), bindings);
}
