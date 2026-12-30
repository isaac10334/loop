import { test } from 'bun:test';
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

// As in component-admission.test.ts, run JCO's WASI worker bindings under Node.
test('private release lock survives transfer and rejects substitution', async () => {
  const bundle = await build({
    entryPoints: [join(import.meta.dir, 'release-lock.proof.ts')],
    bundle: true, packages: 'external', platform: 'node', format: 'esm', write: false,
  });
  const result = spawnSync('node', ['--input-type=module'], {
    cwd: import.meta.dir, input: bundle.outputFiles[0].contents, encoding: 'utf8', timeout: 20_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(result.stdout + result.stderr);
}, 25_000);
