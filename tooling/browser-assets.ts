/**
 * CLI helper for deterministic browser shell asset-digest sync and check.
 * Usage: bun tooling/browser-assets.ts <check|sync> --root <dir> --manifest <path>
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { processBrowserAssetManifest } from '../crates/loop-cli/host-tools/browser-assets';
import { localFile, sha } from '../crates/loop-cli/host-tools/evaluate';

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode !== 'check' && mode !== 'sync') {
    console.error('Usage: bun tooling/browser-assets.ts <check|sync> --root <dir> --manifest <path>');
    process.exit(2);
  }
  let root = process.cwd();
  let manifestPath = 'loop.assets.json';
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--root' && rest[i + 1]) root = resolve(rest[++i]!);
    else if (rest[i] === '--manifest' && rest[i + 1]) manifestPath = rest[++i]!;
    else {
      console.error(`Unknown argument: ${rest[i]}`);
      process.exit(2);
    }
  }
  try {
    const result = await processBrowserAssetManifest(
      { root, manifestPath, mode },
      {
        localFile,
        readFile: async (p) => new Uint8Array(await readFile(p)),
        writeFile: async (p, bytes) => writeFile(p, bytes),
        sha,
      },
    );
    console.log(JSON.stringify({ mode, changed: result.changed, assets: result.manifest.assets.length, drifted: result.drifted }, null, 2));
  } catch (error: any) {
    console.error(JSON.stringify({ code: error?.code ?? 'E_BROWSER_ASSET', message: String(error?.message ?? error), drifted: error?.drifted ?? [] }, null, 2));
    process.exit(1);
  }
}
