/** Explicit test preparation only. The CLI neither installs packages nor reads the checkout. */
import { lstat, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

type Starter = 'headless' | 'browser' | 'native';
type Pins = Record<string, string>;

function packages(kit: Starter) {
  return kit === 'headless' ? ['capabilities', 'host'] : ['capabilities', 'host', 'ui', `host-${kit}`];
}

/** Source tests only; the relocated gate gets versions from the generated manifests instead. */
export async function sourcePins(kit: Starter) {
  const pins: Pins = {};
  for (const id of packages(kit)) {
    const pkg = await Bun.file(resolve(import.meta.dir, '../../packages', id, 'package.json')).json();
    if (pkg.name !== `@loop-kit/${id}` || !!pkg.private !== (id === 'host-native')) {
      throw Error(`Unexpected SDK package identity or visibility: ${id}`);
    }
    pins[pkg.name] = pkg.version;
  }
  return pins;
}

type PackedSdk = { name: string; version: string; private?: boolean; dependencies?: Pins };

export function checkPackedSdk(name: string, pins: Pins, pkg: PackedSdk) {
  const isPrivate = name === '@loop-kit/host-native';
  if (pkg.name !== name || pkg.version !== pins[name] || !!pkg.private !== isPrivate) {
    throw Error(`Unexpected packed identity or visibility for ${name}@${pins[name]}`);
  }
  for (const [dependency, range] of Object.entries(pkg.dependencies ?? {})) {
    const pin = pins[dependency];
    // Bun.semver.satisfies alone also accepts workspace:, file: and link: inputs.
    if (!pin || typeof range !== 'string' || !/^[~^]?\d+\.\d+\.\d+$/.test(range) || !Bun.semver.satisfies(pin, range)) {
      throw Error(`Unresolved packed dependency: ${name} -> ${dependency}@${range}`);
    }
  }
}

export async function starterTarballs(kit: Starter, pins: Pins, publicDir: string, privateDir = resolve('target/npm-pack-private')) {
  const names = packages(kit);
  if (Object.keys(pins).length !== names.length) throw Error(`Unexpected ${kit} dependency set`);
  if (kit === 'native' && await realpath(publicDir) === await realpath(privateDir)) {
    throw Error('Keep private native fixtures outside the public pack directory');
  }
  const dependencies: Pins = {};
  for (const id of names) {
    const name = `@loop-kit/${id}`, version = pins[name];
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw Error(`Expected exact SDK pin ${name}`);
    const isPrivate = id === 'host-native';
    const path = join(isPrivate ? privateDir : publicDir, `loop-kit-${id}-${version}.tgz`);
    if (!(await lstat(path)).isFile()) throw Error(`Expected regular fixture tarball: ${path}`);
    const archive = await new Bun.Archive(await Bun.file(path).bytes()).files();
    const entry = archive.get('package/package.json');
    if (!entry) throw Error(`Missing package manifest: ${path}`);
    checkPackedSdk(name, pins, JSON.parse(await entry.text()));
    dependencies[name] = 'file:' + path.replaceAll('\\', '/');
  }
  return dependencies;
}

/** Only rewrite disposable, generated projects, after validating the original exact pins. */
export async function installStarterFixture(root: string, kit: Starter, publicDir = resolve('target/npm-pack'),
  privateDir = resolve('target/npm-pack-private'), env: Record<string, string | undefined> = process.env) {
  const path = join(root, 'package.json');
  const manifest = await Bun.file(path).json();
  const pins: Pins = manifest.dependencies;
  const dependencies = await starterTarballs(kit, pins, publicDir, privateDir);
  await writeFile(path, JSON.stringify({ ...manifest, dependencies, overrides: dependencies }, null, 2) + '\n');
  const child = Bun.spawn([process.execPath, 'install', '--offline', '--ignore-scripts', '--no-progress'],
    { cwd: root, stdout: 'inherit', stderr: 'inherit', env });
  if (await child.exited) throw Error(`Offline ${kit} fixture preparation failed`);
  for (const [name, version] of Object.entries(pins)) {
    const pkg = await Bun.file(join(root, 'node_modules', name, 'package.json')).json();
    if (pkg.name !== name || pkg.version !== version) throw Error(`Expected installed ${name}@${version}`);
  }
  return pins;
}
