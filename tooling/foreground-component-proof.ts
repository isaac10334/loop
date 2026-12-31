/** Trusted-local proof: compile a foreground draft and preview the exact bytes in Wasmtime. */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { strict as assert } from "node:assert";
import { contentDigest, createBuildRecipe, createForegroundDevelopment, createPinnedBuildProvider,
  createSourceSnapshot, type Digest } from "@loop-kit/workspace";

const run = promisify(execFile);
const sourcePath = "plugin.wat";
const output = "plugin.wasm";
const targetProfile = "loop:cli/invoke-v1";
const task = "compile-wat-component";

function digest(bytes: Uint8Array): Digest {
  return `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
}

async function compiler() {
  const node = Bun.which("node");
  if (!node) throw Error("The local WAT proof requires Node to run the pinned jco CLI");
  const root = resolve(dirname(fileURLToPath(import.meta.resolve("@bytecodealliance/jco"))), "..");
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  const { stdout: version } = await run(node, ["--version"], { env, timeout: 10_000, maxBuffer: 64 * 1024 });
  const support = ["package.json", "src/jco.js", "src/cmd/wasm-tools.js", "src/api.js", "obj/wasm-tools.js", "obj/wasm-tools.core.wasm", "obj/wasm-tools.core2.wasm"];
  const inputs = await Promise.all(support.map(async path => [path, digest(await readFile(join(root, path)))]));
  const pin = await contentDigest(JSON.stringify({ format: "loop-local-wat-toolchain-proof-v1", task, sourcePath, output, node: version.trim(), inputs }));
  return { pin, node, env, entry: join(root, "src/jco.js") };
}

function componentSource(result: "first" | "second"): string {
  return `(component
    (core module $guest
      (memory (export "memory") 1)
      (data (i32.const 16) "${result}")
      (func (export "realloc") (param i32 i32 i32 i32) (result i32) i32.const 64)
      (func (export "invoke") (param i32 i32) (result i32)
        i32.const 0 i32.const 16 i32.store
        i32.const 4 i32.const ${result.length} i32.store
        i32.const 0))
    (core instance $instance (instantiate $guest))
    (func (export "invoke-v1") (param "request" (list u8)) (result (list u8))
      (canon lift (core func $instance "invoke")
        (memory $instance "memory") (realloc (func $instance "realloc")))))`;
}

export async function proveForegroundComponent(cli: string | undefined, verifyBrowser?: (candidate: { digest: Digest; bytes: Uint8Array }) => Promise<string>) {
  if (!cli && !verifyBrowser) throw Error("A foreground execution host is required");
  const root = await mkdtemp(join(tmpdir(), "loop-foreground-proof-"));
  try {
    const tool = await compiler();
    const recipe = await createBuildRecipe({ toolchain: tool.pin, task, outputs: [output] });
    const artifacts = new Map<Digest, Uint8Array>();
    let compilerCalls = 0;
    const buildProvider = createPinnedBuildProvider({
      async resolveRecipe(pin) { if (pin === recipe.digest) return recipe; },
      async execute(request, snapshot, selected, signal) {
        if (request.targetProfile !== targetProfile || selected.digest !== recipe.digest
          || snapshot.dependencies.length || Object.keys(snapshot.files).length !== 1
          || !Object.hasOwn(snapshot.files, sourcePath)) throw Error("Unsupported local proof build inputs");
        signal?.throwIfAborted();
        // This known parser handles the one reviewed task. Recipe data never selects a process or argv.
        const buildDir = await mkdtemp(join(root, "build-"));
        try {
          await writeFile(join(buildDir, sourcePath), snapshot.files[sourcePath]!);
          compilerCalls++;
          await run(tool.node, [tool.entry, "parse", sourcePath, "-o", output], {
            cwd: buildDir, env: tool.env, windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024, signal,
          });
          const bytes = await readFile(join(buildDir, output));
          signal?.throwIfAborted();
          const artifact = digest(bytes);
          artifacts.set(artifact, bytes);
          return { source: snapshot.digest, recipe: selected.digest, toolchain: selected.toolchain,
            targetProfile, outputs: { [output]: artifact } };
        } finally {
          await rm(buildDir, { recursive: true, force: true });
        }
      },
    });
    const plugin = async (args: string[], signal?: AbortSignal) => {
      if (!cli) throw Error("Missing CLI");
      const { stdout } = await run(cli, ["plugin", "--store", join(root, "plugins"), ...args], {
        cwd: root, env: { ...process.env, PATH: "" }, windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024, signal,
      });
      return JSON.parse(stdout) as { operation: string; status: string; sha256: string; outputBase64?: string };
    };
    type Candidate = { digest: Digest; result?: string };
    const executions: { digest: Digest; result: string }[] = [];
    async function invoke(candidate: Candidate, signal?: AbortSignal) {
      let result: string | undefined;
      if (cli) {
        const released = await plugin(["run", candidate.digest.slice(7)], signal);
        assert.equal(released.operation, "run");
        assert.equal(released.status, "ok");
        assert.equal(released.sha256, candidate.digest.slice(7));
        assert.equal(typeof released.outputBase64, "string");
        result = Buffer.from(released.outputBase64!, "base64").toString("utf8");
      }
      if (verifyBrowser) {
        const bytes = artifacts.get(candidate.digest);
        if (!bytes || digest(bytes) !== candidate.digest) throw Error("Browser artifact bytes do not match receipt");
        const actual = await verifyBrowser({ digest: candidate.digest, bytes: new Uint8Array(bytes) });
        if (cli) assert.equal(actual, result);
        result = actual;
      }
      assert.ok(result);
      executions.push({ digest: candidate.digest, result });
      candidate.result = result;
    }
    let active: Candidate | undefined;
    const editor = { selection: 7 };
    const first = await createSourceSnapshot({ [sourcePath]: componentSource("first") });
    const second = await createSourceSnapshot({ [sourcePath]: componentSource("second") });
    const broken = await createSourceSnapshot({ [sourcePath]: "(component" });
    const owner = createForegroundDevelopment<typeof editor, Candidate>({ editor, source: first, buildProvider, ports: {
      async prepare({ receipt, signal, effects }) {
        assert.equal(effects, "read-only");
        const artifact = receipt.outputs[output]!;
        const bytes = artifacts.get(artifact);
        if (!bytes || digest(bytes) !== artifact) throw Error("Preview artifact bytes do not match receipt");
        if (cli) {
          const raw = artifact.slice(7), staged = join(root, `${raw}.wasm`);
          await writeFile(staged, bytes);
          const installed = await plugin(["install", staged, "--sha256", raw], signal);
          assert.equal(installed.sha256, raw);
          assert.equal(installed.operation, "install");
        }
        return { digest: artifact };
      },
      health: invoke,
      // This profile is one-shot and import-free: it owns no shared writer to revoke or restore.
      quiesce() {}, resume() {},
      promote(candidate) { active = candidate; },
      dispose(candidate) { if (candidate === active) active = undefined; },
    } });
    const build = (source: Digest) => owner.build({ source, recipe: recipe.digest, targetProfile, idempotencyKey: source });
    try {
      const firstBuild = await build(first.digest);
      assert.equal(firstBuild.status, "activated", String(firstBuild.error));
      assert.equal(active?.result, "first");
      const firstArtifact = active!.digest;
      owner.edit(second);
      const secondBuild = await build(second.digest);
      assert.equal(secondBuild.status, "activated", String(secondBuild.error));
      assert.equal(active?.result, "second");
      assert.notEqual(active!.digest, firstArtifact);
      owner.edit(broken);
      assert.equal((await build(broken.digest)).status, "failed");
      assert.equal(active?.result, "second");
      assert.equal(owner.inspect().active?.source.digest, second.digest);
      assert.equal(owner.inspect().draft.digest, broken.digest);
      assert.equal(owner.inspect().editor, editor);
      assert.equal(editor.selection, 7);
      const secondArtifact = active!.digest;
      await invoke(active!);
      assert.equal(active!.result, "second");
      const previous = owner.inspect().previous!;
      assert.equal(previous.receipt.outputs[output], firstArtifact);
      const restore = await owner.restore(previous.generation);
      assert.equal(restore.status, "activated", String(restore.error));
      assert.equal(compilerCalls, 3, "Restore must not call the compiler");
      assert.equal(active!.digest, firstArtifact);
      assert.equal(active!.result, "first");
      assert.equal(owner.inspect().draft.digest, broken.digest);
      assert.equal(owner.inspect().editor, editor);
      return { passed: true, recipe: recipe.digest, firstArtifact, secondArtifact, executions,
        restoredArtifact: active!.digest, compilerCalls, failedBuildRetainedDraftAndActive: true, runtime: targetProfile };
    } finally {
      await owner.dispose();
      assert.equal(active, undefined);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Separate from preview. Only the trusted local fixture runs in Node. */
export async function proveGuestWat(draft?: string) {
  if (draft !== undefined && Buffer.byteLength(draft) > 4096) throw Error("transport quota");
  const fixture = draft === undefined ? "./foreground-wat/proof.mjs" : "./foreground-wat/submit.mjs";
  return runGuest(fixture, draft);
}

export function proveGuestManagement() {
  return runGuest("./foreground-wat/management-proof.mjs");
}

export function proveForkRecovery() {
  return runGuest("./foreground-wat/recovery-proof.mjs");
}

async function runGuest(fixture: string, draft?: string) {
  const node = Bun.which("node");
  if (!node) throw Error("The guest WAT proof requires Node 22+");
  const entry = fileURLToPath(new URL(fixture, import.meta.url));
  const job = run(node, [entry], {
    env: {}, windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024,
  });
  job.child.stdin!.end(draft);
  const { stdout, stderr } = await job;
  if (stderr) process.stderr.write(stderr);
  return JSON.parse(stdout);
}

if (import.meta.main) {
  const [cli, ...args] = process.argv.slice(2);
  if (!cli || args.length > (cli === "--guest-wat" ? 1 : 0)) {
    throw Error("Usage: bun tooling/foreground-component-proof.ts <built-loop-binary>|--guest-wat [expression]|--guest-manager");
  }
  const report = cli === "--guest-manager" ? await proveGuestManagement()
    : cli === "--guest-wat" ? await proveGuestWat(args[0]) : await proveForegroundComponent(resolve(cli));
  console.log(JSON.stringify(report, null, 2));
}
