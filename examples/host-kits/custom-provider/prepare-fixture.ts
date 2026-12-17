/** Explicit offline installation of reviewed public tarballs; never links SDK source. */
import { mkdir, copyFile, readFile, writeFile, lstat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';

const source = import.meta.dir;
const packs = resolve(process.argv[2] ?? join(source, '../../../target/npm-pack'));
const artifacts = resolve(process.argv[3] ?? join(source, '.artifacts'));
const fixture = join(artifacts, 'consumer');
const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
const inventory = JSON.parse(await readFile(join(source, 'loop.package.json'), 'utf8'));
// Existing generated fixtures are never silently overwritten, merged or deleted.
try { await lstat(artifacts); throw new Error(`${artifacts} already exists; review/archive it explicitly before preparing again`); }
catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
const sdk = ['@loop-kit/capabilities', '@loop-kit/host', '@loop-kit/ui', '@loop-kit/host-browser'];
if (Object.keys(manifest.dependencies).length !== sdk.length) throw new Error('Expected four browser SDK packages');
const reviewed: { name: string; version: string; filename: string; bytes: Uint8Array; sha256: string }[] = [];
for (const name of sdk) {
  const version = manifest.dependencies[name];
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Expected exact SDK pin ${name}`);
  const filename = `loop-kit-${name.slice('@loop-kit/'.length)}-${version}.tgz`;
  const path = join(packs, filename);
  if (!(await lstat(path)).isFile()) throw new Error(`Expected regular reviewed tarball ${path}`);
  const result = spawnSync('tar', ['-xOf', path, 'package/package.json'], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`Cannot inspect ${path}: ${result.stderr}`);
  const pkg = JSON.parse(result.stdout);
  if (pkg.private || pkg.name !== name || pkg.version !== version) throw new Error(`Not a public packed ${name}@${version}`);
  for (const [dependency, range] of Object.entries(pkg.dependencies ?? {})) {
    const pin = manifest.dependencies[dependency];
    if (!pin || typeof range !== 'string' || !/^[~^]?\d+\.\d+\.\d+$/.test(range) || !Bun.semver.satisfies(pin, range)) {
      throw new Error(`Unresolved packed dependency: ${name} -> ${dependency}@${range}`);
    }
  }
  const bytes = await readFile(path);
  reviewed.push({ name, version, filename, bytes, sha256: new Bun.CryptoHasher('sha256').update(bytes).digest('hex') });
}
await mkdir(join(fixture, 'tarballs'), { recursive: true });
for (const entry of reviewed) {
  await writeFile(join(fixture, 'tarballs', entry.filename), entry.bytes);
  manifest.dependencies[entry.name] = `file:./tarballs/${entry.filename}`;
}
// npm's $ reference follows the generated direct dependency, including its relative file pin.
manifest.overrides = Object.fromEntries(reviewed.map(entry => [entry.name, `$${entry.name}`]));
await writeFile(join(fixture, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
for (const path of [...inventory.sourcePaths.filter((p: string) => !['package.json', 'package-lock.json', 'bun.lock'].includes(p)), 'loop.package.json']) {
  await copyFile(join(source, path), join(fixture, path));
}
await writeFile(join(artifacts, 'tarballs.json'), JSON.stringify(reviewed.map(({ name, version, filename, bytes, sha256 }) => ({ name, version, filename, bytes: bytes.byteLength, sha256 })), null, 2) + '\n');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const installed = spawnSync(npm, ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: fixture, stdio: 'inherit', shell: process.platform === 'win32' });
if (installed.status !== 0) throw new Error(`Explicit fixture install failed (${installed.status}); source manifest is unchanged`);
const locked = spawnSync(process.platform === 'win32' ? 'bun.exe' : 'bun', ['install', '--offline', '--ignore-scripts'], { cwd: fixture, stdio: 'inherit', shell: process.platform === 'win32' });
if (locked.status !== 0) throw new Error(`Bun frozen-lock preparation failed (${locked.status}); source manifest is unchanged`);
for (const { name, version } of reviewed) {
  const pkg = JSON.parse(await readFile(join(fixture, 'node_modules', name, 'package.json'), 'utf8'));
  if (pkg.private || pkg.name !== name || pkg.version !== version) throw new Error(`Expected installed ${name}@${version}`);
}
console.log(`Prepared installed consumer: ${fixture}`);
console.log('Its package-lock.json, bun.lock and local tarballs are build inputs; source package.json retains exact registry pins.');
