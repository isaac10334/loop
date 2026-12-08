import { test, expect } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pinBrowserAssets, processBrowserAssetManifest, writePinnedBrowserAssets } from '../crates/loop-cli/host-tools/browser-assets';
import { generateSourceSnapshotFromManifest } from './plan-generator.mjs';
const sha = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
const bytes = new TextEncoder().encode('pinned guest payload');
const hash = sha(bytes);
const localFile = async (root: string, source: string) => {
  if (source.startsWith('/') || source.split('/').some(part => part === '..' || !part)) throw Object.assign(new Error('outside root'), { code: 'E_CONFIG_ROOT' });
  return `${root}/${source}`;
};
const captureFor = (current: Uint8Array) => async (_path: string) => new Uint8Array(current);
const declared = (overrides: Record<string, unknown> = {}) => ({ source: 'assets/guest.wasm', path: 'guest.wasm', sha256: hash, ...overrides });

test('CLI independently rejects malformed asset declarations and roots', async () => {
  await expect(pinBrowserAssets(null, '/project', localFile, captureFor(bytes), sha)).rejects.toMatchObject({ code: 'E_BROWSER_ASSET' });
  for (const value of [
    declared({ source: '../guest.wasm' }), declared({ path: 'app.js' }), declared({ path:'con.wasm' }), declared({path:'asset.'}), declared({ sha256: 'F'.repeat(64) }),
  ]) {
    await expect(pinBrowserAssets({ assets: [value, ...(value === undefined ? [] : [])] }, '/project', localFile, captureFor(bytes), sha)).rejects.toBeDefined();
  }
  await expect(pinBrowserAssets({ assets: [declared(), declared({ source: 'assets/other.wasm' })] }, '/project', localFile, captureFor(bytes), sha)).rejects.toMatchObject({ code: 'E_BROWSER_ASSET' });
  await expect(pinBrowserAssets({ assets: Array.from({ length: 17 }, (_, i) => declared({ source: `asset/${i}`, path: `asset-${i}` })) }, '/project', localFile, captureFor(bytes), sha)).rejects.toMatchObject({ code: 'E_BROWSER_ASSET' });
});

test('asset bytes are digest checked, pinned for currentness, and copied byte-exactly', async () => {
  const pinned = await pinBrowserAssets({ assets: [declared()] }, '/project', localFile, captureFor(bytes), sha);
  const output = new Map<string, Uint8Array>();
  await writePinnedBrowserAssets(pinned, '/project', '/output', localFile, captureFor(bytes), async (path, content) => { output.set(path, content); }, sha);
  expect([...output.values()][0]).toEqual(bytes);
  await expect(pinBrowserAssets({ assets: [declared()] }, '/project', localFile, captureFor(new TextEncoder().encode('changed')), sha)).rejects.toMatchObject({ code: 'E_STALE_INPUT' });
  await expect(writePinnedBrowserAssets(pinned, '/project', '/output', localFile, captureFor(new TextEncoder().encode('changed')), async () => {}, sha)).rejects.toMatchObject({ code: 'E_STALE_INPUT' });
});

test('browser asset manifest sync/check flow updates digests deterministically and rejects drift (LK-60)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loop-asset-manifest-'));
  try {
    await mkdir(join(dir, 'shell'), { recursive: true });
    await writeFile(join(dir, 'shell', 'styles.css'), 'body { color: #eee; }\n', 'utf8');
    await writeFile(
      join(dir, 'loop.assets.json'),
      JSON.stringify({ version: 1, assets: [{ source: 'shell/styles.css', path: 'styles.css', sha256: '0'.repeat(64) }] }, null, 2),
      'utf8',
    );
    const io = {
      localFile: async (root: string, rel: string) => join(root, rel),
      readFile: async (p: string) => new Uint8Array(await readFile(p)),
      writeFile: async (p: string, b: Uint8Array) => writeFile(p, b),
      sha,
    };
    await expect(
      processBrowserAssetManifest({ root: dir, manifestPath: 'loop.assets.json', mode: 'check' }, io),
    ).rejects.toMatchObject({ code: 'E_STALE_INPUT' });

    const synced = await processBrowserAssetManifest({ root: dir, manifestPath: 'loop.assets.json', mode: 'sync' }, io);
    expect(synced.changed).toBe(true);
    const checked = await processBrowserAssetManifest({ root: dir, manifestPath: 'loop.assets.json', mode: 'check' }, io);
    expect(checked.changed).toBe(false);
    expect(await readFile(join(dir, 'loop.assets.json'), 'utf8')).toEndWith('\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('plan-generator.mjs supports nested relative paths in loop.sources.json and rejects traversal/escapes (LK-60)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loop-sources-nested-'));
  try {
    await mkdir(join(dir, 'src', 'scene', 'shaders'), { recursive: true });
    await writeFile(join(dir, 'src', 'app.ts'), 'export const app = 1;\n', 'utf8');
    await writeFile(join(dir, 'src', 'scene', 'camera.ts'), 'export const cam = 2;\n', 'utf8');
    await writeFile(join(dir, 'src', 'scene', 'shaders', 'sky.wgsl'), '// shader\n', 'utf8');
    await writeFile(
      join(dir, 'loop.sources.json'),
      JSON.stringify({
        version: 1,
        id: 'example:nested-sources',
        sourcePaths: ['src/app.ts', 'src/scene/camera.ts', 'src/scene/shaders/sky.wgsl'],
      }),
      'utf8',
    );
    const result = await generateSourceSnapshotFromManifest(dir, 'loop.sources.json');
    expect(Object.keys(result.snapshot.files)).toEqual([
      'src/app.ts',
      'src/scene/camera.ts',
      'src/scene/shaders/sky.wgsl',
    ]);

    for (const badPath of ['../outside.ts', 'src/../escape.ts', '/abs.ts', 'src\\windows.ts', '.git/config']) {
      await writeFile(
        join(dir, 'loop.sources.json'),
        JSON.stringify({ version: 1, id: 'example:bad', sourcePaths: [badPath] }),
        'utf8',
      );
      await expect(generateSourceSnapshotFromManifest(dir, 'loop.sources.json')).rejects.toThrow();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
