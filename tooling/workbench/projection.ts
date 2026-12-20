/** Isolate a portable Cargo member without editing the derived source or relaxing its pins. */
import { lstat, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const hash = (bytes: string | Uint8Array) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const selection = ['Cargo.toml', 'Cargo.lock', 'package.json', 'crates/loop-core', 'packages/workspace'];

/** Read a materialized Loop view, not a checkout. No glob exclusions inside a package. */
export async function capture(root: string, completeView = false) {
  const files: Record<string, Buffer> = Object.create(null);
  const seen = new Set<string>();
  let bytes = 0;
  async function visit(name: string) {
    const path = join(root, name);
    const stat = await lstat(path);
    const key = name.toLowerCase();
    if (seen.has(key) || seen.size >= 20_000 || /[:\\]/.test(name) || stat.isSymbolicLink()) throw Error(`E_INPUT_ALIAS: ${name}`);
    seen.add(key);
    if (stat.isDirectory()) {
      for (const part of (await readdir(path)).sort()) await visit(`${name}/${part}`);
    } else {
      if (!stat.isFile() || (bytes += stat.size) > 64 * 1024 * 1024) throw Error(`E_INPUT_LIMIT: ${name}`);
      files[name] = await readFile(path);
    }
  }
  for (const parent of ['crates', 'packages']) {
    if (!(await lstat(join(root, parent))).isDirectory()) throw Error(`E_INPUT_ALIAS: ${parent}`);
  }
  if (!(await lstat(root)).isDirectory()) throw Error('E_INPUT_ALIAS: root');
  for (const item of completeView ? (await readdir(root)).sort() : selection) await visit(item);
  const inventory = Object.fromEntries(Object.entries(files).map(([name, data]) => [name, hash(data)]));
  return { files, inventory, bytes, digest: hash(JSON.stringify(inventory)) };
}

type Package = {name: string; version: string; source?: string; checksum?: string};
function pins(lock: string) {
  const entries = (Bun.TOML.parse(lock) as {package: Package[]}).package;
  return new Set(entries.map(({name, version, source, checksum}) => JSON.stringify([name,version,source,checksum])));
}

export function checkSubset(original: string, reduced: string) {
  const approved = pins(original);
  for (const pin of pins(reduced)) if (!approved.has(pin)) throw Error(`E_NEW_DEPENDENCY: ${pin}`);
}

export function projectManifest(manifest: string) {
  const members = (Bun.TOML.parse(manifest) as {workspace: {members: string[]}}).workspace.members;
  if (!members.includes('crates/loop-core')) throw Error('E_MEMBER: missing loop-core');
  const projected = manifest.replace(/^members\s*=\s*\[[^\]]*\]/m, 'members = ["crates/loop-core"]');
  const parsed = Bun.TOML.parse(projected) as {workspace: {members: string[]}};
  if (parsed.workspace.members.join() !== 'crates/loop-core') throw Error('E_MEMBER: unsupported workspace layout');
  return projected;
}

/** Cargo prunes unused entries offline, then the actual planner runs with --locked. */
export async function project(snapshot: Awaited<ReturnType<typeof capture>>, parent: string, cargo: string, signal?: AbortSignal) {
  const root = await mkdtemp(join(parent, 'check-'));
  for (const [name, data] of Object.entries(snapshot.files)) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, name === 'Cargo.toml' ? projectManifest(data.toString()) : data, {flag:'wx'});
  }
  const rust = '[toolchain]\nchannel = "1.98.0"\nprofile = "minimal"\ntargets = ["wasm32-wasip2"]\n';
  await writeFile(join(root, 'rust-toolchain.toml'), rust, {flag:'wx'});
  const child = Bun.spawn([cargo, 'metadata', '--offline', '--format-version', '1', '--filter-platform', 'wasm32-wasip2'], {
    cwd: root, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', signal,
    env: { PATH: process.env.PATH, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME,
      SystemRoot: process.env.SystemRoot, RUSTUP_HOME: process.env.RUSTUP_HOME, CARGO_HOME: process.env.CARGO_HOME,
      RUSTUP_AUTO_INSTALL: '0', TEMP: process.env.TEMP, TMP: process.env.TMP },
  });
  const error = await new Response(child.stderr).text();
  if (await child.exited) throw Error(`E_OFFLINE_CLOSURE: ${error.slice(-4096)}`);
  const lock = await readFile(join(root, 'Cargo.lock'), 'utf8');
  checkSubset(snapshot.files['Cargo.lock']!.toString(), lock);
  const projected = await capture(root);
  const marker=JSON.stringify({ attempt: randomUUID(), source: snapshot.digest, rustToolchain:hash(rust), files: projected.inventory });
  await writeFile(join(root, 'loop-attempt.json'), marker, {flag:'wx'});
  return { root, digest: projected.digest, marker:hash(marker), toolchain:hash(rust) };
}
