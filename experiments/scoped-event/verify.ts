import { subscribe } from './consumer';
import { nativeHost } from './host';
import assert from 'node:assert/strict';

import { generate, readSource } from './generate';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

assert.equal(subscribe(nativeHost), 'unsupported-no-dom');
const source = await readSource();
for (const [name, contents] of Object.entries(generate(source))) {
  const actual = await Bun.file(join(import.meta.dir, name)).text();
  assert.equal(actual.replaceAll('\r\n', '\n'), contents, 'Stale ' + name);
}
for (const changed of [
  source.replace('EventListener?', 'EventListener'),
  source.replace('EventListener?', 'EventHandler?'),
  source.replace('};', '  undefined addEventListener(DOMString type);\n};'),
  source.replace('removeEventListener', 'forget'),
]) assert.throws(() => generate(changed), /Unreviewed/);
const wit = Bun.spawnSync(['wasm-tools', 'component', 'wit', join(import.meta.dir, 'events.wit')]);
assert.equal(wit.exitCode, 0, wit.stderr.toString());
console.log('Generated files current, WIT parsed, four input mutations rejected, native unsupported-no-dom');

const build = await Bun.build({ entrypoints: [join(import.meta.dir, 'trial.ts')], target: 'browser', format: 'iife' });
if (!build.success) throw new AggregateError(build.logs);
const dir = await mkdtemp(join(tmpdir(), 'scoped-event-'));
try {
  const bundle = join(dir, 'trial.js');
  await Bun.write(bundle, build.outputs[0]!);
  const child = Bun.spawn(['node', join(import.meta.dir, 'browser-check.mjs'), bundle],
    { stdout: 'inherit', stderr: 'inherit' });
  assert.equal(await child.exited, 0, 'Chrome trial failed');
} finally {
  await rm(dir, { recursive: true });
}
