import { expect, test } from 'bun:test';
import { workerPackages } from './tool-notices';

test('worker inventory distinguishes Bun layouts from unreviewed or duplicate dependencies', () => {
  const parser = 'node_modules/.bun/typescript@5.9.3/node_modules/typescript/lib/typescript.js';
  const shim = 'node_modules/@bytecodealliance/preview2-shim/lib/browser/io.js';
  const inputs = ['site/workbench/editor.ts', parser, shim.replaceAll('/', '\\')];
  expect([...workerPackages(inputs).keys()]).toEqual(['typescript','@bytecodealliance/preview2-shim']);
  for (const path of ['node:stream', 'node_modules/other/main.js', 'node_modules/typescript/node_modules/extra/main.js',
    'node_modules/other/site/workbench/hidden.js', 'node_modules/typescript/lib/typescript.js'])
    expect(() => workerPackages([...inputs, path])).toThrow();
});
