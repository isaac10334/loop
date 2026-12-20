import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

const root = resolve(import.meta.dir, '../..');
const cli = 'crates/loop-cli/';
const inventory: {
  artifacts: Record<string, { bytes: number; sha256: string }>;
  sources: Record<string, string>;
} = await Bun.file(resolve(root, cli, 'assets/inventory.json')).json();

// Model a fresh checkout of LF text from .gitattributes. A long-lived Windows
// checkout can retain CRLF after attributes change. The separate crate-artifact
// gate must still hash the actual packed bytes without any normalization.
async function checkoutText(path: string) {
  const text = await Bun.file(resolve(root, path)).text();
  const bytes = Buffer.from(text.replaceAll('\r\n', '\n'));
  return { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

test('CLI starter inventory describes the templates in a fresh checkout', async () => {
  const paths: string[] = [];
  for await (const file of new Bun.Glob('templates/**/*').scan({
    cwd: resolve(root, cli),
    onlyFiles: true,
  })) {
    const path = file.replaceAll('\\', '/');
    paths.push(path);
    const record = await checkoutText(cli + path);
    expect(inventory.artifacts[path], path).toEqual(record);
    expect(inventory.sources[cli + path], path).toBe(record.sha256);
  }
  expect(paths.length).toBeGreaterThan(0);
  expect(
    Object.keys(inventory.artifacts)
      .filter((path) => path.startsWith('templates/'))
      .sort(),
  ).toEqual(paths.sort());
});

test('host tool and skill text pins follow checkout attributes', async () => {
  for (const [path, digest] of Object.entries(inventory.sources)) {
    if (
      (path.startsWith(cli + 'host-tools/') && path.endsWith('.ts')) ||
      (path.startsWith('skills/') && path.endsWith('.md'))
    ) {
      expect(digest, path).toBe((await checkoutText(path)).sha256);
    }
  }
});

test('ignored build directories from retired packages cannot enter the inventory', async () => {
  const packages = new Set<string>();
  for (const path of Object.keys(inventory.sources)) {
    const entry = /^(packages\/[^/]+)\/dist\//.exec(path);
    if (entry) packages.add(entry[1]!);
  }
  expect(packages.size).toBeGreaterThan(0);
  for (const path of packages)
    expect(await Bun.file(resolve(root, path, 'package.json')).exists(), path).toBe(true);
});
