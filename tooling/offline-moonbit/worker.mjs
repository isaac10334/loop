import { buildPackage, linkCore } from 'local-compiler';
import { tools, $init } from 'wasm-tools';
import { generate, $init as bindingsReady } from 'js-component-bindgen-component';
const digest = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();
const pkg = 'example/checks/gen/world/validator';

async function compile({ assets, source, helper, count }) {
  const start = performance.now();
  const decode = data => new TextDecoder().decode(data);
  postMessage({ stage: 'compiling' });
  const built = buildPackage({
    pkg, target: 'wasm', pkgSources: [], isMain: false, errorFormat: 'json',
    mbtFiles: [['check.mbt', source], ['helper.mbt', helper], ['ffi.mbt', decode(assets['ffi.mbt'])]],
    stdMiFiles: [['builtin', assets['builtin.mi']], ['prelude', assets['prelude.mi']]],
    miFiles: [], indirectImportMiFiles: [], noOpt: false, enableValueTracing: false,
  });
  if (!built.core) return { diagnostics: built.diagnostics.map(line => JSON.parse(line)) };
  const { result: binary } = linkCore({
    coreFiles: [assets['builtin.core'], built.core], main: pkg, pkgSources: [], target: 'wasm',
    exportedFunctions: ['wasmExportCheck:check'], outputFormat: 'wasm',
    testMode: false, debug: false, noOpt: false, sourceMap: false, sources: {}, stopOnMain: false,
  });
  if (WebAssembly.Module.imports(await WebAssembly.compile(binary)).length) throw Error('core imports');
  await Promise.all([$init, bindingsReady]);
  const embedded = tools.componentEmbed({ binary, witSource: decode(assets['contract.wit']), world: 'validator', stringEncoding: 'utf16' });
  const component = tools.componentNew(embedded, []);
  const signature = tools.componentWit(component).replace(/\s+/g, ' ').trim();
  if (signature !== 'package root:component; world root { export check: func(count: u32) -> u32; }') throw Error(signature);
  const { files, imports } = await generate(component, {
    name: 'validator', instantiation: { tag: 'async' }, base64Cutoff: 0, noTypescript: true, noNodejsCompat: true,
  });
  if (imports.length) throw Error('component imports');
  const modules = new Map(files);
  const url = URL.createObjectURL(new Blob([modules.get('validator.js')], { type: 'text/javascript' }));
  try {
    const { instantiate } = await import(url);
    const app = await instantiate(name => WebAssembly.compile(modules.get(name)), {});
    return { value: app.check(count), sha256: await digest(component), component: component.toBase64(),
      coreBytes: binary.length, elapsedMs: performance.now() - start };
  } finally { URL.revokeObjectURL(url); }
}

self.onmessage = async ({ data }) => {
  try { postMessage(await compile(data)); }
  catch (error) { postMessage({ error: String(error) }); }
};
