/** Build trusted application code, not a loadable guest or a sandbox. */
import { join, resolve } from 'node:path';
import { writeFileSync } from 'node:fs';

const [, , output, ...rest] = process.argv;
if (!output || rest.length) throw Error('usage: bun bundle.ts new-controls.js');
const build = await Bun.build({
  entrypoints: [join(import.meta.dir, 'index.ts')],
  target: 'browser',
  format: 'esm',
  splitting: false,
});
if (!build.success || build.outputs.length !== 1)
  throw Error('Unable to produce self-contained browser controls');
const bytes = new Uint8Array(await build.outputs[0]!.arrayBuffer());
if (bytes.length > 1024 * 1024) throw Error('Controls exceed host limit');
writeFileSync(resolve(output), bytes, { flag: 'wx' });
console.log(Bun.SHA256.hash(bytes, 'hex'));
