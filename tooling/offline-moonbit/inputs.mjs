// Qualification transport only. Chrome receives separate local files, never a bundle.
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pins } from './provider.mjs';

export function inputPaths(compiler, bundle) {
  const jco = fileURLToPath(import.meta.resolve('@bytecodealliance/jco'));
  const obj = join(dirname(jco), '../obj');
  const shim = join(dirname(createRequire(jco).resolve('@bytecodealliance/preview2-shim/cli')), '../browser');
  const local = {
    'moonc-web.cjs': resolve(compiler),
    'contract.wit': resolve('contracts/checks/wit/contract.wit'),
    'ffi.mbt': join(import.meta.dirname, 'ffi.mbt'),
    'worker.mjs': join(import.meta.dirname, 'worker.mjs'),
    'builtin.mi': resolve(bundle, 'builtin/builtin.mi'),
    'builtin.core': resolve(bundle, 'builtin/builtin.core'),
    'prelude.mi': resolve(bundle, 'prelude/prelude.mi'),
  };
  return Object.keys(pins).map(name => local[name] ?? join(name.startsWith('wasm-tools.')
    || name.startsWith('js-component-bindgen-component.') ? obj : shim, name));
}
