/** Bun only. Explicitly trusted developer tools, source templates and private
 * scratch root. No source text, tool path or argv from a guest or the page.
 * No downloads, isolation claim, implicit activation, or cross-user cache. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { defaultTranslator } from '@polyengine/translator';
import { translationSha256 } from '@loop-kit/component-polyengine';
import { decodeResult, encodeRequest, type Gain, type GuestArtifact, type GuestLanguage, type InterpretRequest } from './contract.js';
export type { Gain, GuestArtifact, GuestLanguage, InterpretRequest, InterpretResult } from './contract.js';

const exec = promisify(execFile);
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const base64 = (data: Uint8Array) => Buffer.from(data).toString('base64');
const target = 'wasm32-unknown-unknown';
const abi = join(import.meta.dir, 'abi', 'Cargo.toml');

interface LocalOptions { root: string; signal?: AbortSignal }
interface BuildOptions extends LocalOptions { language: GuestLanguage; gain: Gain; asc?: string; expectedSource?:string }

async function stage({ root, signal }: LocalOptions, prefix: string) {
  signal?.throwIfAborted();
  if (!isAbsolute(root)) throw Error('Expected a private absolute scratch directory');
  await mkdir(root, { recursive: true });
  return mkdtemp(join(root, prefix));
}

async function execute(cwd: string, signal: AbortSignal | undefined, tool: string, args: string[]) {
  signal?.throwIfAborted();
  const env: NodeJS.ProcessEnv = { TEMP: cwd, TMP: cwd, TMPDIR: cwd, CARGO_NET_OFFLINE: 'true' };
  // Keep local tool discovery but do not forward app secrets or preload flags.
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
    'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'RUSTUP_HOME', 'CARGO_HOME']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // The first offline codec build includes proc macros and can take minutes on
  // a busy developer machine. This bounds the direct child, not a process tree.
  const timeout = tool === 'cargo' ? 600_000 : 90_000;
  const { stdout } = await exec(tool, args, { cwd, env, signal, timeout, windowsHide: true, maxBuffer: 128 * 1024 });
  return stdout.trim();
}

/** The reviewed edit is a single typed constant. Reject unknown edits before
 * creating files or invoking a compiler. The returned text is what gets built. */
export async function guestSource(language: GuestLanguage, gain: Gain) {
  if (language !== 'rust' && language !== 'typescript') throw Error('E_GUEST_LANGUAGE');
  if (gain !== 1 && gain !== 2) throw Error('E_GUEST_GAIN');
  const rust = language === 'rust';
  const source = await readFile(join(import.meta.dir, rust ? 'interpret.rs' : 'interpret.ts'), 'utf8');
  const marker = rust ? 'const GAIN: f64 = 1.0;' : 'const GAIN: number = 1;';
  if (source.split(marker).length !== 2) throw Error('E_GUEST_TEMPLATE');
  // Keep the reviewed source pin stable across LF and Windows checkouts.
  return source.replaceAll('\r\n','\n').replace(marker, marker.replace('1', String(gain)));
}

/** Serialize the exact translator plan and adapters, never page-evaluated code. */
export async function prepareTranslation(bytes: Uint8Array) {
  const translator = await defaultTranslator();
  const translation = translator.translate(bytes);
  const { plan, adapters } = translation;
  const sha256 = sha(bytes);
  if (plan.component.sha256 !== sha256 || !translator.buildHash) throw Error('E_TRANSLATOR_IDENTITY');
  return {
    sha256, bytesBase64: base64(bytes), worldDigest: plan.worldDigest,
    translatorBuildHash: translator.buildHash, translationSha256: await translationSha256(translation), plan,
    adapters: [...adapters].map(([name, data]): [string, string] => [name, base64(data)]),
  };
}

/** Compile a fresh behavior module; Cargo reuses only the locked codec in this
 * private root. Optional `asc` is an operator-supplied AssemblyScript 0.28.2
 * bin/asc.js, not a page parameter. Build directories are retained for review. */
export async function buildGuest(options: BuildOptions): Promise<GuestArtifact> {
  const { root, language, gain, signal } = options;
  const source = await guestSource(language, gain);
  if (options.expectedSource !== undefined && options.expectedSource !== source) throw Error('E_GUEST_SOURCE_PIN');
  const cwd = await stage(options, 'build-');
  const run = (tool: string, ...args: string[]) => execute(cwd, signal, tool, args);
  const rust = language === 'rust';
  const file = rust ? 'interpret.rs' : 'interpret.ts';
  await writeFile(join(cwd, file), source);
  let compiler: string;
  if (rust) {
    compiler = await run('rustc', '+stable', '--version');
    await run('rustc', '+stable', '--target', target, '--edition', '2024', '--crate-type', 'cdylib',
      '-Clink-arg=--import-memory', '-Copt-level=s', '-Cpanic=abort', '-Cstrip=symbols', file, '-o', 'behavior.wasm');
  } else {
    const asc = options.asc ?? process.env.WORKBENCH_ASC ?? join(root, 'node_modules', 'assemblyscript', 'bin', 'asc.js');
    if (!isAbsolute(asc)) throw Error('Expected absolute AssemblyScript bin/asc.js');
    const version = await run('node', asc, '--version');
    if (version !== 'Version 0.28.2') throw Error('Expected AssemblyScript 0.28.2');
    compiler = `AssemblyScript ${version}`;
    await run('node', asc, file, '--importMemory', '--runtime', 'stub', '-Oz', '-o', 'behavior.wasm');
  }
  const targetDir = join(root, 'target');
  await run('cargo', '+stable', 'build', '--locked', '--offline', '--jobs', '2', '--release', '--target', target,
    '--manifest-path', abi, '--target-dir', targetDir);
  const codec = await readFile(join(targetDir, target, 'release', 'workbench_invoke.wasm'));
  await writeFile(join(cwd, 'codec.wasm'), codec);
  await run('wasm-tools', 'component', 'new', 'codec.wasm', '--adapt', 'behavior=behavior.wasm', '-o', 'guest.wasm');
  // Inspect the actual outer world, including unused imports that a translator may omit.
  const wit = await run('wasm-tools', 'component', 'wit', 'guest.wasm');
  if (!/^package root:component; world root \{ export invoke-v1: func\(request: list<u8>\) -> list<u8>; \}$/.test(wit.replace(/\s+/g, ' '))) {
    throw Error('E_GUEST_WORLD: expected only invoke-v1 with no host imports');
  }
  const prepared = await prepareTranslation(await readFile(join(cwd, 'guest.wasm')));
  if (prepared.plan.imports.length) throw Error('E_GUEST_IMPORTS');
  const core = await readFile(join(cwd, 'behavior.wasm'));
  signal?.throwIfAborted();
  return { language, gain, source, sourceSha256: sha(source), compiler, coreSha256: sha(core),
    codecSha256: sha(codec), imports: [], ...prepared };
}

/** One-shot invocation via Loop's import-free Wasmtime adapter. Installation
 * verifies the selected bytes and exact ABI in a new private disposable store. */
export async function runWasmtime(options: LocalOptions & { cli: string }, artifact: GuestArtifact, request: InterpretRequest) {
  const input = encodeRequest(request);
  const { sha256, bytesBase64 } = artifact;
  if (!isAbsolute(options.cli) || !/^[0-9a-f]{64}$/.test(sha256)) throw Error('E_GUEST_PIN');
  const cwd = await stage(options, 'invoke-');
  try {
    const plugin = async (operation: string, ...args: string[]) => {
      const raw = await execute(cwd, options.signal, options.cli, ['plugin', '--store', join(cwd, 'store'), operation, ...args]);
      const receipt = JSON.parse(raw);
      if (receipt.operation !== operation || receipt.status !== 'ok' || receipt.sha256 !== sha256 || receipt.profile !== 'invoke-v1') {
        throw Error('E_GUEST_RECEIPT');
      }
      return receipt;
    };
    await writeFile(join(cwd, 'guest.wasm'), Buffer.from(bytesBase64, 'base64'));
    await plugin('install', 'guest.wasm', '--sha256', sha256);
    const result = await plugin('run', sha256, '--input', input);
    return decodeResult(Buffer.from(result.outputBase64, 'base64'));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
