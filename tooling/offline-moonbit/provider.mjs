// Each file is independently supplied. Only this trusted recipe determines what runs.
export const pins = Object.freeze({
  'moonc-web.cjs': 'b792a680ec6d5482da73d74ce9595da7a6fdd90513d3e467bc2101ceaa1200b8',
  'contract.wit': '953df55737e0b179e6653d32265c9653039b28c45f24d7944535f91edbbc119f',
  'builtin.mi': '1cb938a31093e0bda602541f367dea21003bc5cecc49dff839d5a09ac87f4af4',
  'prelude.mi': '09165520e496e0349902fc33bca2619e12f272e2fbda7e9458661dfe64fbbecc',
  'builtin.core': '154234eb15cee91ee306da1611ab764b9dd2cc5859904911561da97c8088de5e',
  'js-component-bindgen-component.core.wasm': '20a18115d461e946c4119d775ea26d9f947b2101eaed6673700748932f227e0a',
  'js-component-bindgen-component.core2.wasm': '2f1f04d96f61947bce00ae60c33937373023d8adcfda0e4cc0a6b5a53476dc03',
  'js-component-bindgen-component.js': '2e6af52713ea46a68b0f6b40e020469cd9288c4cc0da7a8398e238af8d86c963',
  'wasm-tools.core.wasm': '511b0edeec2acef18fc631f3992011c0d04e862778d99e414ff795228ecc2f8d',
  'wasm-tools.core2.wasm': '2f1f04d96f61947bce00ae60c33937373023d8adcfda0e4cc0a6b5a53476dc03',
  'wasm-tools.js': 'a8d2f8395a596fb4fc6f226354d7f34aa9fae6906693ef0d966a2fca73819913',
  'cli.js': 'fc73e8c872db6e100522ae1b41c1b7ae5160ac97629610cae53eb2bc2d320266',
  'config.js': 'ef5271f78522c5ecb7fee3579f73f12a43e85874f6bfcb24d449d0d6e1c9e813',
  'environment.js': '6a755f21d705e98caede66bb86e5aa880deff71c1721c39a641a59d287123298',
  'filesystem.js': '083e8c1be5c4b11264c3be7e15477fc37894723a649445daeaabfb973460acc5',
  'io.js': 'c2429defe2de286efe7579c76e17a627d68846fb9c100260b1f5ea4ddb370096',
  'random.js': '10ca591c575a43051f205ef953861e2bcba3a917e1ffbb40d74c0bc6985c4eb2',
  'worker.mjs': '2e2351b258ed0096862713bf431dac6b37f9c79e0ba4cd29b8b338d611c95085',
  'ffi.mbt': 'cab882ba1e71a8ad39632827e107019719b25fbb4ae7163a21140956677c3a63',
});

const cacheName = 'loop-moonbit-validator-v1';
const key = '/validator-inputs';

async function verify(inputs) {
  const bytes = {};
  for (const [name, pin] of Object.entries(pins)) {
    if (typeof inputs[name] !== 'string') throw Error('missing ' + name);
    const data = Uint8Array.fromBase64(inputs[name]);
    if (new Uint8Array(await crypto.subtle.digest('SHA-256', data)).toHex() !== pin)
      throw Error('stale ' + name);
    bytes[name] = data;
  }
  return bytes;
}

// Accept File objects from a browser picker. Replace the previous set in one put.
export async function installValidator(files) {
  const inputs = Object.create(null);
  for (const file of files) {
    if (!Object.hasOwn(pins, file.name) || file.name in inputs) throw Error('unexpected ' + file.name);
    inputs[file.name] = new Uint8Array(await file.arrayBuffer()).toBase64();
  }
  const bytes = await verify(inputs);
  await (await caches.open(cacheName)).put(key, Response.json(inputs));
  return Object.values(bytes).reduce((total, data) => total + data.length, 0);
}

// Resolve the fixed, acyclic browser imports only after checking every cached file.
export async function acquireValidator() {
  const entry = await (await caches.open(cacheName)).match(key);
  if (!entry) throw Error('missing toolchain');
  const bytes = await verify(await entry.json());
  const assets = Object.fromEntries(['contract.wit', 'ffi.mbt', 'builtin.mi', 'prelude.mi', 'builtin.core']
    .map(name => [name, bytes[name]]));
  const urls = new Map();
  const revoke = () => urls.forEach(url => URL.revokeObjectURL(url));
  const read = name => new TextDecoder().decode(bytes[name]);
  let workerBytes = 0;
  function module(name, source) {
    const blob = new Blob([source], { type: 'text/javascript' });
    workerBytes += blob.size;
    urls.set(name, URL.createObjectURL(blob));
  }
  try {
    module('local-compiler', 'const module = { exports: {} };\n(function(module, exports) {\n'
      + read('moonc-web.cjs') + '\n})(module, module.exports);\n'
      + 'export const { buildPackage, linkCore } = module.exports;');
    for (const name of ['config', 'environment', 'io', 'cli', 'filesystem', 'random']) {
      module(name, read(name + '.js').replace(/from "\.\/(\w+)\.js"/g, (_, dep) => 'from "' + urls.get(dep) + '"'));
    }
    for (const name of ['wasm-tools', 'js-component-bindgen-component']) {
      let source = read(name + '.js').replace(/@bytecodealliance\/preview2-shim\/(\w+)/g, (_, dep) => urls.get(dep));
      for (const suffix of ['.core.wasm', '.core2.wasm']) {
        const file = name + suffix;
        source = source.replace("fetchCompile(new URL('./" + file + "', import.meta.url))",
          "base64Compile('" + bytes[file].toBase64() + "')");
      }
      module(name, source);
    }
    module('worker', read('worker.mjs').replace(/from '([^']+)'/g, (_, dep) => "from '" + urls.get(dep) + "'"));
  } catch (error) {
    revoke();
    throw error;
  }
  const lifetime = new AbortController();
  return {
    workerBytes,
    bindings: Object.freeze({ 'ffi.mbt': read('ffi.mbt'), 'contract.wit': read('contract.wit') }),
    async build({ source, helper, count }, { signal, onCompiling } = {}) {
      const stop = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30000), ...(signal ? [signal] : [])]);
      stop.throwIfAborted();
      const thread = new Worker(urls.get('worker'), { type: 'module' });
      try {
        return await new Promise((resolve, reject) => {
          stop.onabort = () => reject(stop.reason);
          thread.onerror = event => reject(Error(event.message + ' line ' + event.lineno));
          thread.onmessage = event => {
            if (event.data.stage === 'compiling') {
              try { onCompiling?.(); } catch (error) { reject(error); }
            } else resolve(event.data);
          };
          thread.postMessage({ assets, source, helper, count });
        });
      } finally {
        stop.onabort = null;
        thread.terminate();
      }
    },
    dispose() {
      lifetime.abort();
      revoke();
    },
  };
}
