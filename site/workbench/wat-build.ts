import type { BunPlugin } from 'bun';
import { basename, dirname, join } from 'node:path';
import { pins } from '../../tooling/offline-moonbit/provider.mjs';

// Use the existing validator's Jco and browser shim pins. No guest may select
// the compiler path. Embed both Wasm modules so even a cold worker runs offline.
async function pinned(path: string) {
  const bytes = await Bun.file(path).bytes();
  const expected = (pins as Record<string, string>)[basename(path)];
  if (!expected || new Bun.SHA256().update(bytes).digest('hex') !== expected)
    throw Error('Unrecognized Playground compiler input: ' + basename(path));
  return bytes;
}

export const watPlugin: BunPlugin = {
  name: 'playground-wat',
  setup(build) {
    build.onLoad({ filter: /[\\/]preview2-shim[\\/]lib[\\/]browser[\\/].*\.js$/ }, async ({ path }) =>
      ({ contents: await pinned(path), loader: 'js' }));
    build.onLoad({ filter: /[\\/]jco[\\/]obj[\\/]wasm-tools\.js$/ }, async ({ path }) => {
      const dir = dirname(path);
      let contents = new TextDecoder().decode(await pinned(path));
      for (const file of ['wasm-tools.core.wasm', 'wasm-tools.core2.wasm']) {
        const data = Buffer.from(await pinned(join(dir, file))).toString('base64');
        const call = `fetchCompile(new URL('./${file}', import.meta.url))`;
        if (!contents.includes(call)) throw Error('Missing Jco compiler asset: ' + file);
        contents = contents.replace(call, `base64Compile('${data}')`);
      }
      return { contents, loader: 'js' };
    });
  },
};
