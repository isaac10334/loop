import { buildPackage, linkCore } from 'local-compiler';
import { tools, $init } from 'local-assembly';
import { generate } from '@bytecodealliance/jco/component';

// Only the import-free example:checks/validator@1.0.0 scalar ABI qualifies.
const pins = {
  wit: '953df55737e0b179e6653d32265c9653039b28c45f24d7944535f91edbbc119f',
  binding: 'cab882ba1e71a8ad39632827e107019719b25fbb4ae7163a21140956677c3a63',
  builtin: '1cb938a31093e0bda602541f367dea21003bc5cecc49dff839d5a09ac87f4af4',
  prelude: '09165520e496e0349902fc33bca2619e12f272e2fbda7e9458661dfe64fbbecc',
  core: '154234eb15cee91ee306da1611ab764b9dd2cc5859904911561da97c8088de5e',
};
const digest = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();
const pkg = 'example/checks/gen/world/validator';

async function compile({ assets, source, helper, count }) {
  const start = performance.now();
  const bytes = {};
  for (const [key, pin] of Object.entries(pins)) {
    bytes[key] = Uint8Array.fromBase64(assets[key]);
    if (await digest(bytes[key]) !== pin) throw Error('stale ' + key);
  }
  const decode = data => new TextDecoder().decode(data);
  postMessage({ stage: 'compiling' });
  const built = buildPackage({
    pkg, target: 'wasm', pkgSources: [], isMain: false, errorFormat: 'json',
    mbtFiles: [['check.mbt', source], ['helper.mbt', helper], ['ffi.mbt', decode(bytes.binding)]],
    stdMiFiles: [['builtin', bytes.builtin], ['prelude', bytes.prelude]],
    miFiles: [], indirectImportMiFiles: [], noOpt: false, enableValueTracing: false,
  });
  if (!built.core) return { diagnostics: built.diagnostics.map(line => JSON.parse(line)) };
  const { result: binary } = linkCore({
    coreFiles: [bytes.core, built.core], main: pkg, pkgSources: [], target: 'wasm',
    exportedFunctions: ['wasmExportCheck:check'], outputFormat: 'wasm',
    testMode: false, debug: false, noOpt: false, sourceMap: false, sources: {}, stopOnMain: false,
  });
  if (WebAssembly.Module.imports(await WebAssembly.compile(binary)).length) throw Error('core imports');
  await $init;
  const embedded = tools.componentEmbed({ binary, witSource: decode(bytes.wit), world: 'validator', stringEncoding: 'utf16' });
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
