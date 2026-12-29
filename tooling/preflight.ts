/** Local developer checks only. Never import, share or execute a cached result. */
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
  fmt: ['cargo', 'fmt', '--all', '--check'],
  rust: ['cargo', 'test', '--locked', '--workspace', '--all-features'],
  clippy: ['cargo', 'clippy', '--locked', '--workspace', '--all-features', '--all-targets', '--', '-D', 'warnings'],
};
type Check = keyof typeof commands;

// Keep unknown files conservative. A Markdown file inside a crate can be embedded.
export function checksFor(files: string[]): Check[] {
  let sdk = false, rust = false;
  for (const file of files) {
    if (/^(TASKS\.tsv|[^/]+\.md|docs\/(?!public\/).*\.md|knowledge\/.*\.md|\.github\/[^/]+\.md)$/.test(file)) continue;
    if (/^(packages\/|tooling\/|bun\.lock$|package\.json$|tsconfig[^/]*\.json$|scripts\/check-typescript-packages\.ts$)/.test(file)) sdk = true;
    else if (/^(crates\/[^/]+\/(src|tests|examples)\/.*\.rs$|clippy\.toml$|rustfmt\.toml$)/.test(file)) rust = true;
    else sdk = rust = true;
  }
  const checks: Check[] = [];
  if (sdk) checks.push('sdk');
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

function inputs(root: string) {
  return fingerprint(root, paths(root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z')
    .filter(file => file !== 'TASKS.tsv'));
}

export function builtFiles(root: string, packages: string[]) {
  const files = [];
  for (const dir of [...packages, 'crates/loop-cli/host-tools']) {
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
  const snapshot = process.env.CI ? undefined : inputs(root);
  const env = Object.entries(process.env).filter(([k]) =>
    /^(PATH|RUSTFLAGS|RUSTDOCFLAGS|RUSTC|RUSTC_WRAPPER|RUSTUP_TOOLCHAIN|CARGO_HOME|CARGO_TARGET_DIR|CARGO_(BUILD|PROFILE|TARGET)_.*|BUN_OPTIONS|NODE_OPTIONS|NODE_ENV|CC|CXX|RAYON_NUM_THREADS)$/i.test(k)).sort();
  const tools = [root, process.platform, process.arch, Bun.version, env];
  if (checks.includes('sdk')) tools.push(output(root, ['node', '--version']), output(root, ['bun', 'node_modules/typescript/bin/tsc', '--version']));
  if (checks.includes('rust')) for (const cmd of [['rustc', '-vV'], ['cargo', '-V'], ['cargo', 'clippy', '-V'], ['cargo', 'fmt', '--version']]) tools.push(output(root, cmd));
  for (const check of checks) {
    const cmd = commands[check], start = performance.now();
    const key = snapshot && createHash('sha256').update(JSON.stringify([snapshot, tools, cmd])).digest('hex');
    const status = await cachedCheck(join(cache, check), localKey(check, key, process.env), args.includes('--fresh'),
      () => check === 'fmt' ? 'format-only' : builtFiles(root, packages), async () => {
        console.log('+', cmd.join(' '));
        await run(cmd);
        if (snapshot && snapshot !== inputs(root)) throw Error('Inputs changed during verification. Re-run preflight.');
      });
    console.log(`${check} ${status} (${((performance.now() - start) / 1000).toFixed(1)}s)`);
  }
}
