import { expect, test } from 'bun:test';
import { link, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonical, decodeRelease, MAX_BUNDLE, MAX_PIN, packageRelease, sha, utf8 } from './schema';
import { exportRelease, importRelease, resolveExact } from './store';

function sample(profile = 'sync@1') {
  return packageRelease({
    world: 'demo:sample/client@1.0.0', profile, dependencies: {},
    resolved: {
      packages: [{ name: 'demo:sample@1.0.0', worlds: { client: 0 } }],
      worlds: [{ name: 'client', package: 0, imports: {}, exports: {} }], interfaces: [], types: [],
    },
    generators: { rust: 'wit-bindgen@1', moonbit: 'wit-bindgen@1', typescript: 'jco@1', parser: 'wasm-tools@1' },
    files: {
      'wit/world.wit': 'package demo:sample@1.0.0; world client {}',
      'effects.md': 'No effects',
      'vectors.json': '{"version":1,"cases":[{"input":1,"expected":1}]}',
      'generated/rust/client.rs': '// input',
      'generated/typescript/client.d.ts': '// input',
      'generated/moonbit/moon.mod': 'name = "demo/sample"',
    },
  });
}

async function fixture(run: (store: string, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'loop-release-'));
  try {
    await run(join(root, 'store'), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('the largest emitted pin round-trips within the command reader limit', () => {
  const overhead = Buffer.byteLength(canonical(sample('p@1').pin) + '\n') - 1;
  const name = 'p'.repeat(MAX_PIN - overhead);
  const { pin, bytes } = sample(name + '@1');
  expect(Buffer.byteLength(canonical(pin) + '\n')).toBe(MAX_PIN);
  expect(decodeRelease(bytes, pin).profile).toBe(pin.profile);
  expect(() => sample(name + 'p@1')).toThrow('E_CONTRACT_PIN_SIZE');
});

test('a fresh transport hash cannot disguise malformed records or stale bindings', () => {
  const { bytes, pin } = sample();
  const original = utf8(bytes);
  for (const text of [
    original.replace('{', '{"format":"ambiguous",'),
    original.replace('world client {}', 'world changed {}'),
    original.replace('generated/rust/client.rs', 'generated/rust/../client.rs'),
    original.replace('generated/typescript/client.d.ts', 'generated/typescript/CON.d.ts'),
  ]) {
    expect(text).not.toBe(original);
    expect(() => decodeRelease(new TextEncoder().encode(text), { ...pin, release: sha(text) })).toThrow();
  }
  const release = decodeRelease(bytes, pin);
  for (const path of ['generated/rust/client.rs/extra', 'generated/rust/Client.rs']) {
    expect(() => packageRelease({ ...release, files: { ...release.files, [path]: 'alias' } })).toThrow('E_CONTRACT_PATH');
  }
});

test('concurrent duplicate imports publish one complete snapshot and export it offline', () => fixture(async (store, root) => {
  const { bytes, pin } = sample();
  const original = new Uint8Array(bytes);
  const pending = Array.from({ length: 4 }, () => importRelease(store, bytes, pin));
  bytes.fill(0);
  await Promise.all(pending);
  expect(await readdir(store)).toEqual([pin.release.slice(7) + '.json']);
  const copy = join(root, 'offline');
  const exported = await exportRelease(store, pin);
  expect(exported).toEqual(original);
  await importRelease(copy, exported, pin);
  expect(await resolveExact(copy, pin)).toEqual(decodeRelease(original, pin));
}));

test('rejects invalid input before creating the store and never falls back to another pin', () => fixture(async (store, root) => {
  const { bytes, pin } = sample();
  const other = sample('sync@2');
  for (const release of ['../escape', 'sha256:' + 'A'.repeat(64), 'sha256:' + 'a'.repeat(63)]) {
    await expect(importRelease(store, bytes, { ...pin, release })).rejects.toThrow(/exact sha256/);
    await expect(resolveExact(store, { ...pin, release })).rejects.toThrow(/exact sha256/);
  }
  await expect(importRelease(store, bytes, other.pin)).rejects.toThrow();
  await expect(importRelease(store, new Uint8Array(MAX_BUNDLE + 1), pin)).rejects.toThrow(/Oversized/);
  expect(await readdir(root)).toEqual([]);
  await importRelease(store, bytes, pin);
  await expect(resolveExact(store, other.pin)).rejects.toThrow();
  await expect(resolveExact(store, { ...pin, profile: other.pin.profile })).rejects.toThrow();
  await expect(exportRelease(store, { ...pin, world: 'demo:sample/client@2.0.0' })).rejects.toThrow();
  await importRelease(store, other.bytes, other.pin);
  expect(await exportRelease(store, other.pin)).toEqual(other.bytes);
  expect(await exportRelease(store, pin)).toEqual(bytes);
}));

test('a corrupt entry fails every operation and is never silently repaired', () => fixture(async store => {
  const { bytes, pin } = sample();
  await importRelease(store, bytes, pin);
  const path = join(store, pin.release.slice(7) + '.json');
  await writeFile(path, 'tampered');
  await expect(resolveExact(store, pin)).rejects.toThrow();
  await expect(exportRelease(store, pin)).rejects.toThrow();
  await expect(importRelease(store, bytes, pin)).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe('tampered');
  expect(await readdir(store)).toHaveLength(1);
  await truncate(path, MAX_BUNDLE + 1);
  await expect(exportRelease(store, pin)).rejects.toThrow(/oversized/);
}));

test('refuses linked stores and linked files even when the bytes match', () => fixture(async (store, root) => {
  const { bytes, pin } = sample();
  await importRelease(store, bytes, pin);
  const alias = join(root, 'alias');
  await symlink(store, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(resolveExact(alias, pin)).rejects.toThrow(/directory/);
  await expect(importRelease(alias, bytes, pin)).rejects.toThrow(/directory/);
  await link(join(store, pin.release.slice(7) + '.json'), join(root, 'copy'));
  await expect(resolveExact(store, pin)).rejects.toThrow(/Linked/);
  await expect(importRelease(store, bytes, pin)).rejects.toThrow(/Linked/);
}));
