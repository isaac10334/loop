/** After building @loop-kit/host-browser, run with:
 * bun tooling/composed-browser/run.ts receipt.json linked.wasm program.json expected.rgba gpu-id lookup-id '{"key":1}' [expected-response-hex] [guest-failure-key]
 * Use `- '{}'` when lookup isn't imported. --events '[{}, {"keys":["KeyA"]}]' runs two frames.
 * --capture writes a new file at the expected.rgba path instead of asserting an oracle match.
 * --variant receipt-b.json --variant-program program-b.json tests live replacement of one WGSL module.
 * Local evidence only: filenames select the reviewed inputs, not a persistent approval store.
 * Use PLAYWRIGHT_MODULE and CHROME_EXECUTABLE for existing non-default installs.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({ args: process.argv.slice(2), allowPositionals: true,
  options: { capture: { type: "boolean" }, events: { type: "string" },
    variant: { type: "string" }, "variant-program": { type: "string" } } });
const events = JSON.parse(values.events ?? "[{}]");
if (!Array.isArray(events) || !events.length || events.length > 256) throw Error("Expected 1..256 frame events");
const [receiptPath, componentPath, programPath, expectedPath, gpuId, lookupId, grants, expectedResponse, failureKey] = positionals;
if (!receiptPath || !componentPath || !programPath || !expectedPath || !gpuId || !lookupId || !grants || (expectedResponse && !/^(?:[0-9a-f]{2})+$/.test(expectedResponse))) {
  throw Error("Expected receipt.json linked.wasm program.json expected.rgba gpu-id lookup-id lookup-json [expected-response-hex] [guest-failure-key]");
}
const lookup = JSON.parse(grants);
if (lookup === null || Array.isArray(lookup) || typeof lookup !== "object") throw Error("Expected JSON object of lookup entries");
const [receipt, component, program] = await Promise.all([receiptPath, componentPath, programPath].map(path => Bun.file(path).bytes()));
const digest = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const pins = { receipt: digest(receipt), profile: JSON.parse(new TextDecoder().decode(receipt)).sha256,
  component: digest(component), program: digest(program) };
if (!!values.variant !== !!values["variant-program"]) throw Error("Supply both --variant and --variant-program");
const alternative = values.variant && values["variant-program"] ? {
  receipt: await Bun.file(values.variant).bytes(), program: await Bun.file(values["variant-program"]).bytes(),
} : undefined;
const variant = alternative && { receipt: digest(alternative.receipt), program: digest(alternative.program),
  profile: JSON.parse(new TextDecoder().decode(alternative.receipt)).sha256 };
const build = await Bun.build({ entrypoints: [`${import.meta.dir}/page.mjs`], target: "browser", format: "esm" });
if (!build.success || build.outputs.length !== 1) throw new AggregateError(build.logs, "Browser build failed");

// JCO's browser entry fetches two translator modules relative to import.meta.url.
const jco = dirname(fileURLToPath(import.meta.resolve("@bytecodealliance/jco")));
const prefix = `/${crypto.randomUUID()}/`;
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
  const { pathname } = new URL(request.url);
  if (request.method !== "GET" || !pathname.startsWith(prefix)) return new Response(null, { status: 404 });
  const path = pathname.slice(prefix.length);
  switch (path) {
    case "": return new Response('<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>Component readback</title><script type="module" src="./page.js"></script>',
      { headers: { "content-type": "text/html", "content-security-policy": "default-src 'none'; script-src 'self' blob: 'wasm-unsafe-eval'; connect-src 'self'; img-src data:" } });
    case "page.js": return new Response(build.outputs[0]!, { headers: { "content-type": "text/javascript" } });
    case "js-component-bindgen-component.core.wasm":
    case "js-component-bindgen-component.core2.wasm":
      return new Response(Bun.file(resolve(jco, "../obj", path)), { headers: { "content-type": "application/wasm" } });
    case "inputs": return Response.json({ pins, gpuId, lookupId, lookup, failureKey, events, variant });
    case "variant-receipt": return new Response(alternative?.receipt, { status: alternative ? 200 : 404 });
    case "variant-program": return new Response(alternative?.program, { status: alternative ? 200 : 404 });
    case "receipt": return new Response(receipt);
    case "component": return new Response(component);
    case "program": return new Response(program);
    default: return new Response(null, { status: 404 });
  }
} });
try {
  // Keep the reference bytes outside the browser, independent of guest and translator.
  const chrome = Bun.spawn(["node", `${import.meta.dir}/chrome.mjs`, new URL(prefix, server.url).href,
    resolve(expectedPath), expectedResponse ?? "", values.capture ? "capture" : "verify"], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  const status = await chrome.exited;
  if (status) throw Error(`Chrome runner exited ${status}`);
} finally {
  await server.stop(true);
}
