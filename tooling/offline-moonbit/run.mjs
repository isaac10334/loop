// Local qualification only. Never download, install or write a compiler bundle to the checkout.
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strict as assert } from 'node:assert';

const [compiler, cache] = process.argv.slice(2);
if (!compiler || !cache) throw Error('Expected private moonc-web.cjs and prepared moonbit-check cache');
const pins = await Bun.file('examples/moonbit-check/pins.json').json();
const bind = 'wit-bindgen-0.64.1-x86_64-windows/wit-bindgen.exe';
const validator = 'wasm-tools-1.263.0-x86_64-windows/wasm-tools.exe';
const wit = 'contracts/checks/wit/contract.wit';
const bundle = join(cache, 'moon/lib/core/_build/wasm/release/bundle');
const obj = fileURLToPath(new URL('../obj/', import.meta.resolve('@bytecodealliance/jco')));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function pinned(path, pin) {
  const bytes = await Bun.file(path).bytes();
  assert.equal(hash(bytes), pin, path);
  return bytes;
}
const compilerBytes = await pinned(compiler, 'b792a680ec6d5482da73d74ce9595da7a6fdd90513d3e467bc2101ceaa1200b8');
await pinned(join(cache, bind), pins.executables[bind]);
await pinned(join(cache, validator), pins.executables[validator]);
const wasmtime = Bun.which('wasmtime');
assert(wasmtime);
await pinned(wasmtime, 'f0c4bc5dacd3b94e792ac2aaaa5d57720ec493dfbaef2d0bf57b37e1c029e832');

// Jco 1.15.2 normally fetches these siblings relative to import.meta.url.
// Inline them so a blob worker needs neither a server nor a fetch shim.
const build = await Bun.build({
  entrypoints: [join(import.meta.dir, 'worker.mjs')], target: 'browser', format: 'esm',
  plugins: [{ name: 'offline-tools', setup(builder) {
    builder.onResolve({ filter: /^local-compiler$/ }, () => ({ path: 'compiler', namespace: 'private' }));
    builder.onLoad({ filter: /.*/, namespace: 'private' }, () => ({ contents: compilerBytes, loader: 'js' }));
    builder.onResolve({ filter: /^local-assembly$/ }, () => ({ path: join(obj, 'wasm-tools.js') }));
    builder.onLoad({ filter: /[\\/](wasm-tools|js-component-bindgen-component)\.js$/ }, async ({ path }) => {
      let contents = await Bun.file(path).text();
      for (const suffix of ['.core.wasm', '.core2.wasm']) {
        const name = path.split(/[\\/]/).pop().replace(/\.js$/, suffix);
        const data = await Bun.file(join(obj, name)).arrayBuffer();
        const call = "fetchCompile(new URL('./" + name + "', import.meta.url))";
        assert(contents.includes(call));
        contents = contents.replace(call, "base64Compile('" + Buffer.from(data).toString('base64') + "')");
      }
      return { contents, loader: 'js' };
    });
  } }],
});
if (!build.success || build.outputs.length !== 1) throw new AggregateError(build.logs);
const dir = await mkdtemp(join(tmpdir(), 'validator-'));
try {
  const generated = Bun.spawnSync([resolve(cache, bind), 'moonbit', wit, '--out-dir', dir]);
  assert.equal(generated.exitCode, 0, generated.stderr.toString());
  const assets = {};
  for (const [name, path] of Object.entries({
    wit, binding: join(dir, 'gen/world/validator/ffi.mbt'),
    builtin: join(bundle, 'builtin/builtin.mi'), prelude: join(bundle, 'prelude/prelude.mi'),
    core: join(bundle, 'builtin/builtin.core'),
  })) assets[name] = Buffer.from(await Bun.file(path).bytes()).toString('base64');
  const worker = await build.outputs[0].text();
  const template = await Bun.file('examples/moonbit-check/check.mbt').text();
  const child = Bun.spawn(['node', join(import.meta.dir, 'chrome.mjs'), dir, resolve(cache, validator), wasmtime], {
    stdin: new Blob([JSON.stringify({ worker, sha256: hash(worker), assets, template })]), stdout: 'inherit', stderr: 'inherit',
  });
  assert.equal(await child.exited, 0);
} finally { await rm(dir, { recursive: true, force: true }); }
