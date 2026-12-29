/** Opt-in Windows acceptance. All changes, including negative probes, stay in fresh generated projects. */
import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { starterTarballs, sourcePins } from './starter-fixture';

const args = process.argv.slice(2);
assert(args.length === 2 && args.every(arg => isAbsolute(arg)),
  'Usage: bun tooling/host-kit-verification/provider-pair.ts <CLI> <new output directory> (absolute paths)');
const [binary, output] = args as [string, string];
const packs = join(output, 'public'), privatePacks = join(output, 'private');
for (const key of ['PLAYWRIGHT_MODULE', 'CHROME_EXECUTABLE']) assert(isAbsolute(process.env[key] ?? ''), `Set an absolute ${key}`);
const checkout = await realpath(resolve(import.meta.dir, '../..'));
const outside = relative(checkout, join(await realpath(dirname(output)), basename(output)));
assert(isAbsolute(outside) || /^\.\.[\\/]/.test(outside), 'Stage outside the checkout');
await mkdir(output);
const cli = join(output, 'loop.exe');
await copyFile(binary, cli);
const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: '', NODE_OPTIONS: '', BUN_OPTIONS: '', BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' };
delete env.LOOP_HOST_SOURCE;

async function command(cmd: string[], denied?: string, cwd = output) {
  const child = Bun.spawn(cmd, { cwd, env, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (denied) {
    assert(code !== 0 && (out + err).includes(denied), `Expected ${denied}, got ${code}: ${out} ${err}`);
    return;
  }
  assert.equal(code, 0, `${cmd[0]} failed: ${out} ${err}`);
  return out;
}

await mkdir(packs);
await mkdir(privatePacks);
for (const name of ['capabilities', 'host', 'ui', 'host-browser', 'host-native']) {
  const destination = name === 'host-native' ? privatePacks : packs;
  await command([process.execPath, 'pm', 'pack', '--ignore-scripts', '--destination', destination],
    undefined, join(checkout, 'packages', name));
}

// Each realm records the same events. Native workers have independent files and browser documents have independent timelines.
const marker = {
  native: `const file = new URL('../.loop/provider-' + crypto.randomUUID() + '.log', import.meta.url);
  const mark = (event: string) => appendFileSync(file, event + '\\n');`,
  browser: `const mark = (event: string) => performance.mark('provider-' + event);`,
};
for (const kit of ['native', 'browser'] as const) {
  const root = join(output, kit);
  const target = kit === 'native' ? 'desktop' : 'web';
  await command([cli, 'create', root, '--kit', kit, '--yes', '--json']);
  const manifest = join(root, 'package.json');
  const project = await Bun.file(manifest).json();
  const pins = project.dependencies;
  assert.deepEqual(pins, await sourcePins(kit));
  const archives = await starterTarballs(kit, pins, packs, privatePacks);
  await writeFile(manifest, JSON.stringify({ ...project, dependencies: archives, overrides: archives }));
  // Resolve only the local archives into the lock required by the evaluator. No dependency installation.
  await command([process.execPath, 'install', '--lockfile-only', '--offline', '--ignore-scripts'], undefined, root);
  for (const [name, file] of Object.entries(archives)) {
    const destination = join(root, 'node_modules', name);
    await mkdir(destination, { recursive: true });
    await command(['tar', '-xf', file.slice('file:'.length), '--strip-components=1', '-C', destination]);
  }
  const provider = join(root, 'src/status-provider.ts');
  const original = await readFile(provider, 'utf8');
  const activate = 'await registration.activate();';
  assert.equal(original.split(activate).length, 2);
  await writeFile(provider, (kit === 'native' ? "import { appendFileSync } from 'node:fs';\n" : '') +
    original.replace(activate, `${activate}
  ${marker[kit]}
  mark('active');
  scope.defer(async () => {
    mark('disposing');
    await new Promise(resolve => setTimeout(resolve, 350));
    mark('disposed');
  });`));
  const inspect = [cli, 'inspect', root, '--config', 'loop.config.ts', '--target', target, '--evaluate-config', '--trust-local-config', '--json'];
  const config = join(root, 'loop.config.ts');
  const valid = await readFile(config, 'utf8');
  const invalid = valid.replace(`${kit}({})`, `${kit}({profile:'wrong-profile'})`);
  assert.notEqual(valid, invalid);
  try {
    await writeFile(config, invalid);
    await command(inspect, `Unsupported ${kit} profile`);
  } finally {
    await writeFile(config, valid);
  }
  const envelope = JSON.parse((await command(inspect))!);
  assert.equal(envelope.executedConfig, true);
  const { verifyHostPlan } = await import(pathToFileURL(Bun.resolveSync('@loop-kit/host', root)).href);
  const plan = verifyHostPlan(envelope.result);
  assert.equal(plan.targetId, target);
  assert.deepEqual(plan.kit, { id: `loop:kit/${kit}`, version: '0.1.0' });
  assert.deepEqual(plan.profile, { id: `loop:profile/${kit}-ts`, version: '0.1.0' });
  assert.equal(plan.coordinator.specifier, `@loop-kit/host-${kit}`);
  assert.deepEqual(plan.plugins.map((p: {key: string}) => p.key).sort(), kit === 'native' ? ['status'] : ['dom', 'status']);
  const plugin = plan.plugins.find((p: {key: string}) => p.key === 'status');
  assert.deepEqual(plugin.identity, { id: 'example:provider/status', version: '1.0.0' });
  assert.equal(plugin.contributions.length, 1);
  const [service] = plugin.contributions;
  assert.equal(service.host, 'application');
  assert.deepEqual(service.provides, [{ kind: 'provider', host: 'application', id: 'example:hello/status', version: '1', serviceId: 'main' }]);
  assert.deepEqual(service.entry, { specifier: './src/status-provider.ts', export: 'setup',
    sha256: new Bun.CryptoHasher('sha256').update(await readFile(provider)).digest('hex') });
  assert.deepEqual(service.options, { greeting: 'Hello from Loop' });
  await writeFile(join(output, kit + '-plan.json'), JSON.stringify(plan, null, 2) + '\n');
  console.log(kit, plan.planId, 'verified, wrong profile rejected');
}
console.log(await command(['pwsh', '-NoProfile', '-File', join(import.meta.dir, 'provider-native.ps1'),
  '-Cli', cli, '-Project', join(output, 'native'), '-Output', join(output, 'wry')]));
console.log(await command(['node', join(import.meta.dir, 'provider-browser.mjs'), output]));
