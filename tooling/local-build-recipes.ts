/** Fixed, trusted-local proof executor. Not a sandbox or a general tool resolver. */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { contentDigest, createBuildRecipe, createPinnedBuildProvider, createSourceSnapshot,
  type BuildProvider, type Digest, type SourceSnapshot } from "@loop-kit/workspace";

export const kinds = ["rust", "typescript"] as const;
type Kind = typeof kinds[number];
type Pins = { readonly host: string; readonly rust: Digest; readonly typescript: Digest };
type Tools = Partial<Record<Kind, string>>;

function hostTarget() {
  if (process.arch === "x64" && process.platform === "win32") return "x86_64-pc-windows-msvc";
  if (process.arch === "x64" && process.platform === "linux") return "x86_64-unknown-linux-gnu";
  throw new Error("E_TOOL_HOST: this proof supports Windows and Linux x64 only");
}

function sha256(bytes: Uint8Array): Digest {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

async function fileDigest(path: string, signal?: AbortSignal): Promise<Digest> {
  signal?.throwIfAborted();
  if (!(await stat(path)).isFile()) throw new Error(`Not a regular tool file: ${path}`);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return `sha256:${hash.digest("hex")}`;
}

// Pin the actual Rust compiler (not a rustup shim), its distribution libraries,
// and host target libraries. Neither proof uses a package cache or a linker.
async function inventory(kind: Kind, executable: string, host: string, signal?: AbortSignal) {
  if (!isAbsolute(executable)) throw new Error("Expected an absolute, operator-approved tool path");
  const entry = await realpath(executable);
  const bin = dirname(entry), sysroot = dirname(bin);
  const files: [string, Digest][] = [["compiler", await fileDigest(entry, signal)]];
  if (kind === "rust") {
    if (!/^rustc(?:\.exe)?$/.test(basename(entry))) throw new Error("Expected the installed rustc executable");
    const groups = [["bin", /\.dll$/i], ["lib", /\.so(?:\..*)?$/],
      [`lib/rustlib/${host}/lib`, /\.(?:rlib|rmeta|dll|so)(?:\..*)?$/]] as const;
    // Windows installs the driver in bin; Linux installs it in lib.
    let hasDriver = false;
    for (const [relative, matches] of groups) {
      const root = join(sysroot, relative);
      const names = (await readdir(root)).filter(name => matches.test(name)).sort();
      if (relative === "bin" || relative === "lib") hasDriver ||= names.some(name => name.includes("rustc_driver"));
      else if (!names.some(name => name.startsWith("libcore-"))) throw new Error("Rust host target libraries are absent");
      for (const name of names) files.push([`${relative}/${name}`, await fileDigest(join(root, name), signal)]);
    }
    if (!hasDriver) throw new Error("Rust compiler driver is absent; use the installed compiler, not rustup's shim");
  }
  return { entry, sysroot, digest: await contentDigest(JSON.stringify(files)) };
}

/** Explicit operator enrollment; no downloads, probes, or execution. Review and retain the resulting pins. */
export async function pinLocalTools(rust: string, typescript: string): Promise<Pins> {
  const host = hostTarget();
  return { host, rust: (await inventory("rust", rust, host)).digest,
    typescript: (await inventory("typescript", typescript, host)).digest };
}

/** Inspect from literal pins alone. No tool discovery, filesystem, network, or process launch. */
export async function inspectLocalRecipes(pins: unknown) {
  const data = pins as Partial<Pins> | null;
  const digest = /^sha256:[a-f0-9]{64}$/;
  if (!data || (data.host !== "x86_64-pc-windows-msvc" && data.host !== "x86_64-unknown-linux-gnu")
    || typeof data.rust !== "string" || !digest.test(data.rust)
    || typeof data.typescript !== "string" || !digest.test(data.typescript)) throw new Error("Invalid local tool pins");
  const host = data.host;
  return Promise.all(kinds.map(async kind => {
    const rust = kind === "rust";
    const input = rust ? "lib.rs" : "main.ts";
    const output = rust ? "proof.ll" : "proof.js";
    const source = await createSourceSnapshot({ [input]: rust
      ? '#![no_std]\n#[unsafe(no_mangle)]\npub extern "C" fn proof_answer() -> u32 { 42 }\n'
      : 'export const proofAnswer: number = 42;\n' });
    const argv = Object.freeze(rust
      ? ["--sysroot", "$SYSROOT", "--target", host, "--edition=2024", "--crate-name", "proof", "--crate-type=lib",
        "--emit=llvm-ir", "-o", output, input]
      : ["--config=./bunfig.toml", "build", input, "--target=browser", "--packages=external", `--outfile=${output}`]);
    const manifest = Object.freeze({ format: "loop-local-build-proof-v1", kind, host, inventory: data[kind]!,
      offline: true, source: source.digest, argv, bunConfig: rust ? null : '[install]\nauto = "disable"\n' });
    const recipe = await createBuildRecipe({ toolchain: await contentDigest(JSON.stringify(manifest)),
      task: rust ? "compile-rust-ir" : "bundle-typescript", outputs: [output] });
    return Object.freeze({ manifest, recipe, source, output, targetProfile: `loop:local-proof/${kind}/${host}` });
  }));
}

type Plan = Awaited<ReturnType<typeof inspectLocalRecipes>>[number];

type ProcessEvent = "spawned" | "joined";

/** A direct child only: rustc emits IR without linking; Bun bundles one import-free file. */
async function runCompiler(executable: string, argv: string[], cwd: string, signal?: AbortSignal,
  observe?: (event: ProcessEvent) => void) {
  signal?.throwIfAborted();
  const { SystemRoot, SYSTEMROOT } = process.env;
  const windowsRoot = SystemRoot ?? SYSTEMROOT;
  const child = Bun.spawn([executable, ...argv], { cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    env: { PATH: "", HOME: cwd, USERPROFILE: cwd, TMP: cwd, TEMP: cwd, TMPDIR: cwd,
      ...(windowsRoot ? { SystemRoot: windowsRoot } : {}) }, windowsHide: true });
  const kill = () => { if (child.exitCode === null) child.kill(9); };
  signal?.addEventListener("abort", kill, { once: true });
  const timeout = setTimeout(kill, 30_000);
  try {
    observe?.("spawned");
    if (signal?.aborted) kill();
    const exit = await child.exited;
    signal?.throwIfAborted();
    if (exit !== 0) throw new Error(`E_BUILD_FAILED: compiler exited ${exit}`);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", kill);
    kill();
    await child.exited;
    observe?.("joined");
  }
}

/** The host owns pins, executable bindings and staging. A recipe only selects an approved plan. */
export function localBuildProof(plans: readonly Plan[], tools: Tools, root: string,
  observe?: (event: ProcessEvent) => void) {
  const approved = new Map(plans.map(plan => [plan.recipe.digest, plan]));
  const bindings = { ...tools };
  const artifacts = new Map<Digest, Uint8Array>();
  const provider: BuildProvider = {
    async build(request, snapshot: SourceSnapshot, signal) {
      let artifact: { digest: Digest; bytes: Uint8Array } | undefined;
      const pinned = createPinnedBuildProvider({
        async resolveRecipe(pin) {
          const plan = approved.get(pin);
          if (!plan) throw new Error("E_RECIPE_UNAPPROVED: no approved local recipe for the pin");
          return plan.recipe;
        },
        async execute(input, source, recipe) {
          const plan = approved.get(recipe.digest)!;
          if (input.targetProfile !== plan.targetProfile || source.digest !== plan.source.digest) {
            throw new Error("E_OFFLINE_INPUT: the proof accepts only its pinned, dependency-free source and target");
          }
          const { kind, host, argv, bunConfig } = plan.manifest;
          if (host !== hostTarget()) throw new Error("E_TOOL_HOST: tool pin is for another host");
          const candidate = bindings[kind];
          if (!candidate) throw new Error(`E_TOOL_MISSING: no approved ${kind} tool binding`);
          const tool = await inventory(kind, candidate, host, signal).catch(cause => {
            signal?.throwIfAborted();
            throw new Error(`E_TOOL_OFFLINE: approved ${kind} tool is unavailable locally; nothing was installed`, { cause });
          });
          signal?.throwIfAborted();
          if (tool.digest !== plan.manifest.inventory) throw new Error(`E_TOOL_PIN_MISMATCH: ${kind} tool bytes differ`);
          const stage = await mkdtemp(join(root, "build-"));
          try {
            for (const [name, text] of Object.entries(source.files)) await writeFile(join(stage, name), text);
            if (bunConfig !== null) await writeFile(join(stage, "bunfig.toml"), bunConfig);
            await runCompiler(tool.entry, argv.map(arg => arg === "$SYSROOT" ? tool.sysroot : arg), stage, signal, observe);
            const bytes = await readFile(join(stage, plan.output));
            signal?.throwIfAborted();
            artifact = { bytes, digest: sha256(bytes) };
            return { source: source.digest, recipe: recipe.digest, toolchain: recipe.toolchain,
              targetProfile: input.targetProfile, outputs: { [plan.output]: artifact.digest } };
          } finally {
            await rm(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
          }
        },
      });
      const receipt = await pinned.build(request, snapshot, signal);
      signal?.throwIfAborted();
      if (!artifact) throw new Error("Local build returned no artifact");
      artifacts.set(artifact.digest, artifact.bytes);
      return receipt;
    },
  };
  return { provider, artifactCount: () => artifacts.size, readArtifact: (digest: Digest) => artifacts.get(digest)?.slice() };
}
