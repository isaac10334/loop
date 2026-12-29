import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { transpile } from '@bytecodealliance/jco';

const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const loadModule = bytes => import('data:text/javascript;base64,' + Buffer.from(bytes).toString('base64'));

function rustClient(dir, root, version) {
  mkdirSync(join(dir, 'src'), { recursive: true });
  for (const file of ['Cargo.toml', 'Cargo.lock', 'src/lib.rs']) {
    copyFileSync(new URL('./rust/' + file, import.meta.url), join(dir, file));
  }
  copyFileSync(join(root, 'generated/rust/client.rs'), join(dir, 'src/bindings.rs'));
  const target = 'wasm32-unknown-unknown';
  function build(guestVersion) {
    execFileSync('cargo', ['+stable', 'build', '--offline', '--locked', '--release',
      ...(guestVersion === 2 ? ['--features', 'owned'] : []),
      '--target', target, '--target-dir', 'target', '--color', 'never'], { cwd: dir, stdio: 'pipe' });
  }
  if (version === 2) {
    assert.throws(() => build(1), error => {
      const diagnostics = String(error.stderr);
      return diagnostics.includes('error[E0308]') && diagnostics.includes('expected `Swatch`, found `&Swatch`');
    });
  }
  build(version);
  return join(dir, 'target', target, 'release/palette_client.wasm');
}

function moonClient(dir, root, version, { moonHome, wasmTools }) {
  cpSync(join(root, 'generated/moonbit'), dir, { recursive: true });
  const world = join(dir, 'gen/world/client');
  const pkg = join(world, 'moon.pkg');
  writeFileSync(pkg, 'import {\n  "sample/palette/interface/sample/palette/colors" @colors,\n}\n' +
    readFileSync(pkg, 'utf8'));
  const source = version === 1 ? 'borrow.mbt' : 'own.mbt';
  copyFileSync(new URL('./moonbit/' + source, import.meta.url), join(world, 'main.mbt'));
  execFileSync(join(moonHome, 'bin/moon'), ['build', '--target', 'wasm', '--release'], {
    cwd: dir, env: { ...process.env, MOON_HOME: moonHome },
  });
  const embedded = join(dir, 'embedded.wasm');
  execFileSync(wasmTools, ['component', 'embed', join(root, 'wit'), '-w', 'client',
    join(dir, '_build/wasm/release/build/gen/gen.wasm'), '--encoding', 'utf16', '-o', embedded]);
  return embedded;
}

function buildClient(directory, tools, { root }, version, language) {
  const dir = join(directory, language + version);
  const core = language === 'rust'
    ? rustClient(dir, root, version)
    : moonClient(dir, root, version, tools);
  const component = join(dir, 'client.wasm');
  execFileSync(tools.wasmTools, ['component', 'new', core, '-o', component]);
  execFileSync(tools.wasmTools, ['validate', component]);
  const bytes = readFileSync(component);
  // jco strips version suffixes and may elide type-only imports.
  const wit = execFileSync(tools.wasmTools, ['component', 'wit'], { input: bytes, encoding: 'utf8' });
  const colors = `sample:palette/colors@${version}.0.0`;
  assert.deepEqual([...wit.matchAll(/\bimport\s+([^;]+);/g)].map(m => m[1]).sort(),
    ['sample:identity/keys@1.0.0', colors]);
  assert.match(wit, /export run: func\(\) -> u32;/);
  return { bytes, version, language, colors, sha256: digest(bytes) };
}

async function runClient(client, provider, offered, expected) {
  assert.equal(digest(client.bytes), client.sha256);
  const { files } = await transpile(client.bytes, {
    name: 'client', instantiation: 'async', typescript: false, base64Cutoff: 0,
  });
  const { instantiate } = await loadModule(files['client.js']);
  const instance = await instantiate(name => WebAssembly.compile(files[name]), {
    'sample:palette/colors': provider.imports,
  });
  const result = instance.run();
  assert.equal(result, expected);
  const report = provider.report();
  const first = client.version === 1;
  const reads = first ? 2 : 1;
  const calls = first ? [['client', 'open', 42]] : [];
  for (let i = 0; i < reads; i++) {
    if (first) calls.push(['client', 'value', 42]);
    if (offered === 2) calls.push(['provider', 'open', 42], ['provider', 'value', 42]);
  }
  assert.deepEqual(report.calls, calls);
  assert.deepEqual(report.drops, { client: first ? 1 : 0, provider: offered === 2 ? reads : 0 });
  assert.equal(report.live, 0);
  provider.revoke();
  assert.throws(() => instance.run(), /palette grant revoked/);
  assert.deepEqual(provider.report(), report);
  return { result, ...report, revoked: 'denied' };
}

export async function exerciseClients({ directory, tools, v1, v2, select }) {
  const releases = [v1, v2];
  const vectors = releases.map(({ root }, index) => {
    const vectors = JSON.parse(readFileSync(join(root, 'vectors.json'), 'utf8'));
    assert.deepEqual(vectors, { version: 1, cases: [{ input: 42, expected: index ? 42 : 84 }] });
    return vectors.cases[0];
  });
  const source = readFileSync(new URL('./provider.mjs', import.meta.url));
  const adapterSourceSha256 = digest(source);
  let loads = 0;
  async function connect(client, offered, adapter) {
    const wanted = releases[client.version - 1];
    const route = await select(wanted.pin, releases[offered - 1].pin, adapter);
    assert.equal(route, adapter ? 'adapter' : 'direct');
    loads++;
    const { createProvider } = await loadModule(source);
    const expected = vectors[client.version - 1].expected;
    const provider = createProvider(offered, route === 'adapter');
    try {
      const normal = await runClient(client, provider, offered, expected);
      // Revoke after acquisition, before the real guest's first read. A
      // trapped caller can no longer perform its normal resource drop.
      const interrupted = createProvider(offered, route === 'adapter');
      const open = interrupted.imports.open;
      interrupted.imports.open = key => {
        const handle = open(key);
        interrupted.revoke();
        return handle;
      };
      try {
        await assert.rejects(runClient(client, interrupted, offered, expected), /palette grant revoked/);
      } finally {
        interrupted.dispose();
        interrupted.dispose();
      }
      const aborted = interrupted.report();
      assert.equal(aborted.live, 0);
      assert.deepEqual(aborted.drops, client.version === 1 ? { client: 1, provider: 0 } : { client: 0, provider: 1 });
      return { ...normal, aborted };
    } finally { provider.dispose(); }
  }

  const clients = [];
  for (const language of ['rust', 'moonbit']) {
    const [old, current] = releases.map((release, index) =>
      buildClient(directory, tools, release, index + 1, language));
    const before = loads;
    await assert.rejects(connect(old, 2), { code: 'E_CONTRACT_SKEW' });
    assert.equal(loads, before);
    const direct = await connect(old, 1);
    const upgraded = await connect(current, 2);
    const bridge = await connect(old, 2, adapterSourceSha256);
    // Re-transpile and instantiate the original pinned bytes with fresh grants.
    assert.deepEqual(await connect(old, 1), direct);
    assert.deepEqual(await connect(current, 2), upgraded);
    clients.push({ language, artifacts: [old, current].map(({ colors, sha256 }) => ({ colors, sha256 })),
      skew: 'denied before provider load', direct, upgraded, bridge, rollback: [old.sha256, current.sha256] });
  }
  return { staleRust: 'E0308', adapterSourceSha256, clients };
}
