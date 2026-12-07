/** Run the black-box WIT-boundary oracle in a Chrome Web Worker (and optional native parity). */
import { defaultTranslator } from "@polyengine/translator";
import { translationSha256 } from "@loop-kit/component-polyengine";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

let seed = 20261207;
let sequences = 2;
let steps = 14;
let outPath: string | null = null;
let parity = false;

const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (arg === "--seed") seed = Number(args[++i]);
  else if (arg === "--sequences") sequences = Number(args[++i]);
  else if (arg === "--steps") steps = Number(args[++i]);
  else if (arg === "--out") outPath = args[++i] ?? null;
  else if (arg === "--parity") parity = true;
  else throw new Error(`Unknown flag: ${arg}`);
}

const output = resolve("target/wit-oracle-browser", String(Date.now()));
await mkdir(output, { recursive: true });

const translator = await defaultTranslator();
const names = {
  document: "loop_document_guest",
  changed: "loop_document_guest_v2",
  runaway: "loop_document_runaway_guest",
  budget: "loop_document_budget_guest",
} as const;

const components: Record<string, unknown> = {};
for (const [key, name] of Object.entries(names)) {
  const bytes = new Uint8Array(await Bun.file(`target/document-tool/${name}.wasm`).arrayBuffer());
  const translation = translator.translate(bytes);
  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const preparedSha256 = await translationSha256(translation);
  components[key] = {
    artifact: {
      sha256,
      translationSha256: preparedSha256,
      worldDigest: translation.plan.worldDigest,
      profile: "document",
    },
    bytes: Buffer.from(bytes).toString("base64"),
    translation: {
      plan: translation.plan,
      adapters: [...translation.adapters].map(([k, v]) => [k, Array.from(v)]),
    },
  };
}
await Bun.write(join(output, "components.json"), JSON.stringify(components));

for (const [entry, outfile] of [
  ["tooling/wit-oracle-browser/oracle-browser.ts", "app.js"],
  ["tooling/host-browser/worker.ts", "worker.js"],
]) {
  const build = await Bun.build({
    entrypoints: [entry!],
    target: "browser",
    format: "esm",
    minify: false,
  });
  if (!build.success) throw new AggregateError(build.logs, `Browser build failed: ${entry}`);
  await Bun.write(join(output, outfile!), build.outputs[0]!);
}

await Bun.write(
  join(output, "index.html"),
  '<!doctype html><html lang="en"><meta charset="utf-8"><title>Loop WIT Oracle (Browser Worker)</title><link rel="icon" href="data:,"><script type="module" src="./app.js"></script></html>',
);

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname);
    if (!["/", "/app.js", "/worker.js", "/components.json", "/index.html"].includes(path)) {
      return new Response("Not found", { status: 404 });
    }
    const file = Bun.file(join(output, path === "/" ? "index.html" : path.slice(1)));
    return new Response(file, { headers: { "cache-control": "no-store" } });
  },
});

try {
  const child = Bun.spawn(
    [
      "node",
      "tooling/wit-oracle-browser/chrome-oracle.mjs",
      server.url.href,
      output,
      String(seed),
      String(sequences),
      String(steps),
    ],
    { stdout: "inherit", stderr: "inherit", stdin: "ignore" },
  );
  const status = await child.exited;
  if (status !== 0) throw new Error(`Chrome WIT oracle exited ${status}`);
} finally {
  await server.stop(true);
}

const browserReceipt = (await Bun.file(join(output, "browser-oracle-receipt.json")).json()) as {
  passed: boolean;
  seed: number;
  artifact: { sha256: string };
};

if (outPath) {
  await Bun.write(outPath, JSON.stringify(browserReceipt, null, 2) + "\n");
}

if (parity) {
  const nativeOut = join(output, "native-oracle-receipt.json");
  const native = Bun.spawn(
    [
      "cargo",
      "run",
      "--locked",
      "-p",
      "loop-cli",
      "--",
      "oracle",
      "target/document-tool/loop_document_guest.wasm",
      "--seed",
      String(seed),
      "--sequences",
      String(sequences),
      "--steps",
      String(steps),
      "--calibration-guest",
      "guest-v2=target/document-tool/loop_document_guest_v2.wasm",
      "--calibration-guest",
      "runaway=target/document-tool/loop_document_runaway_guest.wasm",
      "--calibration-guest",
      "budget=target/document-tool/loop_document_budget_guest.wasm",
      "--out",
      nativeOut,
    ],
    { stdout: "inherit", stderr: "inherit", stdin: "ignore" },
  );
  const status = await native.exited;
  if (status !== 0) throw new Error(`Native WIT oracle exited ${status}`);
  const nativeReceipt = (await Bun.file(nativeOut).json()) as {
    passed: boolean;
    seed: number;
    artifact: { sha256: string };
  };
  if (
    !nativeReceipt.passed ||
    !browserReceipt.passed ||
    nativeReceipt.artifact.sha256 !== browserReceipt.artifact.sha256 ||
    nativeReceipt.seed !== browserReceipt.seed
  ) {
    throw new Error("Cross-host WIT oracle parity mismatch");
  }
  const parityReceipt = {
    schemaVersion: 1,
    profile: "loop:document-tool@0.1.0",
    seed,
    artifactSha256: browserReceipt.artifact.sha256,
    nativePassed: nativeReceipt.passed,
    browserPassed: browserReceipt.passed,
  };
  await Bun.write(join(output, "parity-receipt.json"), JSON.stringify(parityReceipt, null, 2) + "\n");
  console.log("CROSS_HOST_PARITY=" + JSON.stringify(parityReceipt));
}
