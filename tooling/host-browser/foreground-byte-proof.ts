/** Run the foreground WAT/Wasmtime proof and the very same receipt-pinned bytes in Chrome. */
import { defaultTranslator } from "@polyengine/translator";
import { translationSha256 } from "@loop-kit/component-polyengine";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { proveForegroundComponent } from "../foreground-component-proof";

const [cli, ...unexpected] = process.argv.slice(2);
if (!cli || unexpected.length) throw Error("Usage: bun tooling/host-browser/foreground-byte-proof.ts <built-loop-binary>|--browser-only");
const run = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "loop-foreground-chrome-"));
try {
  const scripts = new Map<string, Blob>();
  for (const [path, entry] of [["/app.js", "foreground-byte-page.ts"], ["/worker.js", "foreground-byte-worker.ts"]] as const) {
    const build = await Bun.build({ entrypoints: [`tooling/host-browser/${entry}`], target: "browser", format: "esm" });
    if (!build.success || build.outputs.length !== 1) throw new AggregateError(build.logs, "Foreground browser build failed");
    scripts.set(path, build.outputs[0]!);
  }
  const translator = await defaultTranslator();
  let candidate: string | undefined;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    const headers = { "cache-control": "no-store" };
    if (path === "/") return new Response('<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><script type="module" src="/app.js"></script>', { headers: { ...headers, "content-type": "text/html" } });
    if (path === "/candidate.json" && candidate) return new Response(candidate, { headers: { ...headers, "content-type": "application/json" } });
    const script = scripts.get(path);
    if (script) return new Response(script, { headers: { ...headers, "content-type": "text/javascript" } });
    return new Response("Not found", { status: 404 });
  } });
  try {
    const browserResults: unknown[] = [];
    const browserDigests: string[] = [];
    const foreground = await proveForegroundComponent(cli === "--browser-only" ? undefined : resolve(cli), async input => {
      const translation = translator.translate(input.bytes);
      candidate = JSON.stringify({ digest: input.digest, bytes: Buffer.from(input.bytes).toString("base64"),
        translationSha256: await translationSha256(translation), worldDigest: translation.plan.worldDigest,
        translation: { plan: translation.plan, adapters: [...translation.adapters].map(([path, bytes]) => [path, Array.from(bytes)]) } });
      const profile = await mkdtemp(join(root, "chrome-"));
      try {
        const node = Bun.which("node");
        if (!node) throw Error("Node is required for Playwright");
        const { stdout } = await run(node, [resolve("tooling/host-browser/foreground-byte-chrome.mjs"), server.url.href, profile, String(browserResults.length)], { timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true });
        const result = JSON.parse(stdout);
        if (result.digest !== input.digest || typeof result.result !== "string" || !result.browser) throw Error("Chrome result does not match the foreground receipt");
        browserResults.push(result);
        browserDigests.push(result.digest);
        return result.result;
      } finally { candidate = undefined; await rm(profile, { recursive: true, force: true }); }
    });
    const expected = [foreground.firstArtifact, foreground.secondArtifact, foreground.secondArtifact, foreground.restoredArtifact];
    if (browserDigests.length !== expected.length || expected.some((pin, index) => pin !== browserDigests[index])) {
      throw Error("Expected Chrome proof for both new candidates and the restored artifact");
    }
    console.log(JSON.stringify({ foreground, browserResults, translatorBuildHash: translator.buildHash }, null, 2));
  } finally { await server.stop(true); }
} finally { await rm(root, { recursive: true, force: true }); }
