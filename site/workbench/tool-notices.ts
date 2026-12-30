import { join } from 'node:path';

export const noticeFile = 'tool-notices.txt';

// Inspect Bun's resolved inputs so an updated transitive dependency cannot silently
// add code under a notice for a different package. Jco binary pins live in wat-build.
export function workerPackages(inputs: string[]) {
  const packages = new Map<string, string>();
  for (const input of inputs) {
    const path = input.replaceAll('\\', '/');
    if (!path.includes('node_modules/') && /(^|\/)site\/workbench\/[^/]+\.(ts|js)$/.test(path)) continue;
    const match = /^(.*\bnode_modules\/(typescript|@bytecodealliance\/(?:jco|preview2-shim)))\/(?!.*node_modules\/)/.exec(path);
    if (!match) throw Error('Review notices for new Playground input ' + input);
    const root = match[1]!;
    const name = match[2]!;
    if (packages.has(name) && packages.get(name) !== root) throw Error('Multiple copies of ' + name);
    packages.set(name, root);
  }
  return packages;
}

async function pinned(file: string, digest: string) {
  const bytes = await Bun.file(file).bytes();
  if (new Bun.SHA256().update(bytes).digest('hex') !== digest)
    throw Error('Review changed Playground input ' + file);
  return new TextDecoder().decode(bytes);
}

export async function toolNotices(inputs: string[]) {
  const packages = workerPackages(inputs);
  async function checked(name: string, version: string) {
    const dir = packages.get(name);
    if (!dir) throw Error('Missing Playground dependency ' + name);
    const pkg = await Bun.file(join(dir, 'package.json')).json();
    if (pkg.name !== name || pkg.version !== version) throw Error('Review notices for ' + name);
    return dir;
  }
  const ts = await checked('typescript', '5.9.3');
  await checked('@bytecodealliance/jco', '1.15.2');
  const shim = await checked('@bytecodealliance/preview2-shim', '0.17.9');
  await pinned(join(ts, 'lib/typescript.js'), '3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675');
  const license = await pinned(join(ts, 'LICENSE.txt'), 'a7d00bfd54525bc694b6e32f64c7ebcf5e6b7ae3657be5cc12767bce74654a47');
  const notices = await pinned(join(ts, 'ThirdPartyNoticeText.txt'), '1af3c68039c57e539422da82a4faada506ce6d0ea6f90e0b699d02dbcdb7a90c');
  const llvm = await pinned(join(shim, 'LICENSE'), '268872b9816f90fd8e85db5a28d33f8150ebb8dd016653fb39ef1f94f2686bc5');
  const wasm = (await Bun.file(join(import.meta.dir, 'wasm-notices.txt')).text()).replaceAll('\r\n','\n');
  if (new Bun.SHA256().update(wasm).digest('hex') !== '196a030542ee041b561f73e8b59cab75fa5faef2088d1642706b198bcff401e6')
    throw Error('Review changed WebAssembly notices.');
  return [
    'Loop Playground — direct browser tools',
    'TypeScript 5.9.3 · Apache-2.0\nCopyright (c) Microsoft Corporation. All rights reserved.\nhttps://github.com/microsoft/TypeScript/tree/v5.9.3\nLoop bundles and minifies the parser with Node module loading disabled.',
    license, notices,
    '@bytecodealliance/jco 1.15.2 and @bytecodealliance/preview2-shim 0.17.9 · Apache-2.0 WITH LLVM-exception\nhttps://github.com/bytecodealliance/jco/tree/jco-v1.15.2\nhttps://github.com/bytecodealliance/jco/tree/preview2-shim-v0.17.9\nLoop bundles and minifies the browser shim and generated bindings. The two wasm-tools core modules are embedded unchanged in the worker instead of fetched separately.',
    llvm,
    'Additional notices for the embedded WebAssembly tools\nhttps://github.com/bytecodealliance/jco/blob/jco-v1.15.2/Cargo.lock\nwasm-tools 0.240.0, wit-bindgen 0.47.0 and Rust standard library contributors · Apache-2.0 option\nutf8_iter 1.0.4 · Copyright Mozilla Foundation',
    wasm,
  ].join('\n\n');
}
