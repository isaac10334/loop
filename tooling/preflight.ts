/** Local developer checks only. Never import, share or execute a cached result. */
import { rustSelection } from './preflight-cargo';
import { packageJobs } from './package-jobs';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

function output(root: string, cmd: string[]) {
  const result = Bun.spawnSync(cmd, { cwd: root, stderr: 'inherit' });
  if (result.exitCode !== 0) throw Error(`Failed: ${cmd.join(' ')}`);
  return new TextDecoder('utf-8', { fatal: true }).decode(result.stdout);
}

function paths(root: string, ...args: string[]) {
  return output(root, ['git', ...args]).split('\0').filter(Boolean);
}

export function changedFiles(root: string, base: string) {
  if (!base || base.startsWith('-')) throw Error('Expected a Git base revision');
  const from = output(root, ['git', 'merge-base', base, 'HEAD']).trim();
  return [...new Set([
    ...paths(root, 'diff', '--no-renames', '--name-only', '-z', from, '--'),
    ...paths(root, 'ls-files', '--others', '--exclude-standard', '-z'),
  ])].sort();
}

const commands = {
  sdk: ['bun', 'run', 'verify'],
  boundary: ['bun', 'run', 'repo', 'check'],
  fmt: ['cargo', 'fmt', '--all', '--check'],
  rust: ['cargo', 'test', '--locked', '--workspace', '--all-features'],
  clippy: ['cargo', 'clippy', '--locked', '--workspace', '--all-features', '--all-targets', '--', '-D', 'warnings'],
};
type Check = keyof typeof commands;

const manifest = /^(Cargo\.lock|Cargo\.toml|crates\/[^/]+\/Cargo\.toml)$/;
const rustSource = /^crates\/[^/]+\/(src|tests|examples)\/.*\.rs$/;

// Keep unknown files conservative. A Markdown file inside a crate can be embedded.
export function checksFor(files: string[]): Check[] {
  let sdk = false, rust = false, boundary = false;
  for (const file of files) {
    if (/^(TASKS\.tsv|[^/]+\.md|docs\/(?!public\/).*\.md|knowledge\/.*\.md|\.github\/[^/]+\.md)$/.test(file)) continue;
    if (/^(packages\/|tooling\/|bun\.lock$|package\.json$|tsconfig[^/]*\.json$|scripts\/check-typescript-packages\.ts$)/.test(file)) sdk = true;
    else if (manifest.test(file)) boundary = rust = true;
    else if (rustSource.test(file) || /^(clippy\.toml$|rustfmt\.toml$)/.test(file)) rust = true;
    else sdk = rust = true;
  }
  const checks: Check[] = [];
  if (sdk) checks.push('sdk');
  if (boundary) checks.push('boundary');
  if (rust) checks.push('fmt', 'rust', 'clippy');
  return checks;
}

// Hash actual worktree bytes, including additions, deletions and executable modes.
// A symlink (or nested repo) can hide inputs outside the snapshot. Don't memoize it.
export function fingerprint(root: string, files: string[]): string | undefined {
  const hash = createHash('sha256');
  for (const file of [...new Set(files)].sort()) {
    const path = join(root, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) return;
    hash.update(JSON.stringify([file, stat.mode, createHash('sha256').update(readFileSync(path)).digest('hex')]));
  }
  return hash.digest('hex');
}

function sources(root: string) {
  return paths(root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z')
    .filter(file => file !== 'TASKS.tsv');
}

function sdkSource(file: string) {
  return !manifest.test(file) && !rustSource.test(file);
}

export function builtFiles(root: string, packages: string[]) {
  return distDigest(root, [...packages, 'crates/loop-cli/host-tools']);
}

function distDigest(root: string, packages: string[]) {
  const files = [];
  for (const dir of packages) {
    const dist = dir + '/dist';
    if (!lstatSync(join(root, dist), { throwIfNoEntry: false })?.isDirectory()) return;
    const before = files.length;
    for (const f of readdirSync(join(root, dist), { recursive: true, withFileTypes: true })) {
      if (!f.isDirectory()) files.push(relative(root, join(f.parentPath, f.name)));
    }
    if (before === files.length) return;
  }
  return files.length ? fingerprint(root, files) : undefined;
}

export async function cachedCheck(
  path: string, key: string | undefined, fresh: boolean,
  outputs: () => string | undefined, execute: () => Promise<void>,
) {
  if (!key) {
    await execute();
    return 'passed';
  }
  const stamp = () => {
    const artifacts = outputs();
    return artifacts && JSON.stringify([key, artifacts]);
  };
  const expected = !fresh && stamp();
  if (expected && lstatSync(path, { throwIfNoEntry: false })?.isFile() &&
      readFileSync(path, 'utf8') === expected) return 'reused';
  rmSync(path, { force: true });
  await execute();
  const result = stamp();
  if (result) writeFileSync(path, result, { flag: 'wx' });
  return 'passed';
}

// External test binaries and artifact directories can change at a fixed path.
// Leave the checkout's ordinary result alone when testing another producer.
export function localKey(check: Check, key: string | undefined, env: NodeJS.ProcessEnv) {
  if (env.CI || (check === 'rust' && (env.LOOP_TEST_BINARY !== undefined ||
      env.LOOP_DOCUMENT_ARTIFACT_DIR !== undefined))) return;
  return key;
}

export async function preflight(root: string, packages: string[], args: string[], run: (cmd: string[]) => Promise<void>) {
  let base = 'origin/main';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--base') base = args[++i] ?? '';
    else if (!['--plan', '--fresh'].includes(args[i])) throw Error(`Unknown preflight argument: ${args[i]}`);
  }
  const changed = changedFiles(root, base);
  const checks = checksFor(changed);
  console.log(`Since merge base with ${base}: ${changed.length} changed paths. Local checks: ${checks.join(', ') || 'none'}`);
  if (args.includes('--plan') || !checks.length) return;
  const cache = join(root, 'target', 'local-preflight');
  mkdirSync(cache, { recursive: true });
  const files = sources(root);
  const snapshot = process.env.CI ? undefined : fingerprint(root, files);

  // Rust embeds the built worker. Keep workspace sources (workbench projection)
  // and all unknown files, but isolate other known SDK package sources.
  const rustSourceInput = (file: string) =>
    !packages.some(dir => dir !== 'packages/workspace' && file.startsWith(dir + '/'));
  const rustInput = snapshot && checks.includes('rust') && fingerprint(root, files.filter(rustSourceInput));
  const selected = rustInput ? rustSelection(root, changed.filter(rustSourceInput)) : undefined;
  const env = environment();
  const common = [root, process.platform, process.arch, Bun.version, env];
  const sdkTools = checks.includes('sdk') || checks.includes('boundary') ? sdkVersions(root) : [];
  const rustTools = checks.includes('rust') ? [['rustc', '-vV'], ['cargo', '-V'], ['cargo', 'clippy', '-V'],
    ['cargo', 'fmt', '--version']].map(cmd => output(root, cmd)) : [];
  for (const check of checks) {
    const start = performance.now();
    const cmd = commands[check].flatMap(flag => selected && flag === '--workspace'
      ? selected.flatMap(name => ['-p', name]) : [flag]);
    const tools = check === 'sdk' || check === 'boundary' ? sdkTools : rustTools;
    const input = check === 'sdk' && snapshot ? fingerprint(root, files.filter(sdkSource))
      : check === 'boundary' ? snapshot : rustInput;
    const key = input && digest([input, common, tools, cmd]);
    const status = await cachedCheck(join(cache, check), localKey(check, key, process.env), args.includes('--fresh'),
      () => check === 'fmt' || check === 'boundary' ? 'source-only' : builtFiles(root, packages), async () => {
        if (check === 'sdk' && key) cmd.push(args.includes('--fresh') ? '--refresh-packages' : '--incremental');
        console.log('+', cmd.join(' '));
        await run(cmd);
        if (snapshot && snapshot !== fingerprint(root, sources(root))) throw Error('Inputs changed during verification. Re-run preflight.');
      });
    console.log(`${check} ${status} (${((performance.now() - start) / 1000).toFixed(1)}s)`);
  }
}

function environment() {
  return Object.entries(process.env).filter(([k]) =>
    /^(PATH|RUSTFLAGS|RUSTDOCFLAGS|RUSTC|RUSTC_WRAPPER|RUSTUP_TOOLCHAIN|CARGO_HOME|CARGO_TARGET_DIR|CARGO_(BUILD|PROFILE|TARGET)_.*|BUN_OPTIONS|NODE_OPTIONS|NODE_ENV|CC|CXX|RAYON_NUM_THREADS)$/i.test(k)).sort();
}

function sdkVersions(root: string) {
  return [output(root, ['node', '--version']), output(root, ['bun', 'node_modules/typescript/bin/tsc', '--version'])];
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

type Package = { name: string; path: string; allows: string[] };

// Each receipt binds the entire prerequisite closure. An unrelated package edit
// preserves it, while changing even a transitive source invalidates it.
export async function incrementalPackages<T extends Package>(
  root: string, packages: T[], run: (pkg: T) => Promise<void>, fresh = false,
) {
  const cache = join(root, 'target', 'local-preflight');
  mkdirSync(cache, { recursive: true });
  const files = sources(root).filter(sdkSource);
  const snapshot = fingerprint(root, files);
  if (!snapshot) return packageJobs(packages, run);
  const byName = new Map(packages.map(pkg => [pkg.name, pkg]));
  const owns = (pkg: T, file: string) => file.startsWith(pkg.path + '/');
  const shared = fingerprint(root, files.filter(file => !packages.some(pkg => owns(pkg, file))));
  const common = [root, process.platform, process.arch, Bun.version, environment(), sdkVersions(root), shared];
  const pending = new Map<string, string>();
  await packageJobs(packages, async pkg => {
    const closure = new Set([pkg]);
    for (const member of closure) for (const name of member.allows) closure.add(byName.get(name)!);
    const members = [...closure];
    const dirs = members.map(member => member.path);
    const inputs = fingerprint(root, files.filter(file => members.some(member => owns(member, file))));
    const path = join(cache, digest(pkg.name));
    const receipt = () => {
      const outputs = distDigest(root, dirs);
      return outputs && inputs && shared && digest([common, pkg.name, inputs, outputs]);
    };
    const expected = !fresh && receipt();
    if (expected && lstatSync(path, { throwIfNoEntry: false })?.isFile() && readFileSync(path, 'utf8') === expected) {
      console.log(pkg.name, 'reused');
      return;
    }
    rmSync(path, { force: true });
    await run(pkg);
    const result = receipt();
    if (result) pending.set(path, result);
  });
  if (snapshot !== fingerprint(root, sources(root).filter(sdkSource))) throw Error('Package inputs changed during verification');
  for (const [path, result] of pending) writeFileSync(path, result, { flag: 'wx' });
}
