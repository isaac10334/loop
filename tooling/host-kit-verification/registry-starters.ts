/** Post-npm, pre-Windows release gate. No tarball rewrites or workspace links. */
import assert from 'node:assert/strict';
import { copyFile, lstat, mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sourcePins } from './starter-fixture';

const binary = process.argv[2];
if (!binary) throw Error('Usage: bun tooling/host-kit-verification/registry-starters.ts <extracted-loop.exe>');
const stage = await mkdtemp(join(tmpdir(), 'loop-public-'));
const cli = join(stage, process.platform === 'win32' ? 'loop.exe' : 'loop');
await copyFile(resolve(binary), cli);
const registry = 'https://registry.npmjs.org';
const env = { ...process.env, BUN_INSTALL_CACHE_DIR: join(stage, 'cache') };
async function run(cwd: string, args: string[]) {
  const child = Bun.spawn(args, { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' });
  const output = await new Response(child.stdout).text();
  assert.equal(await child.exited, 0, `Failed: ${args.join(' ')}`);
  return output;
}

for (const [kit, target] of [['headless', 'service'], ['browser', 'web']] as const) {
  const cwd = join(stage, kit);
  const pins = await sourcePins(kit);
  await run(stage, [cli, 'create', cwd, '--kit', kit, '--yes', '--json']);
  const file = join(cwd, 'package.json');
  const original = await Bun.file(file).text();
  const manifest = JSON.parse(original);
  assert.deepEqual(manifest.dependencies, pins);
  assert(!manifest.overrides && !manifest.resolutions);
  const install = [process.execPath, 'install', '--registry', registry, '--ignore-scripts'];
  await run(cwd, install);
  const lock = Bun.JSONC.parse(await Bun.file(join(cwd, 'bun.lock')).text()) as {packages: Record<string, string[]>};
  assert.deepEqual(Object.keys(lock.packages).sort(), Object.keys(pins).sort());
  for (const [name, version] of Object.entries(pins)) {
    const path = join(cwd, 'node_modules', name);
    assert(!(await lstat(path)).isSymbolicLink());
    assert.equal(await realpath(path), join(await realpath(cwd), 'node_modules', name));
    const installed = await Bun.file(join(path, 'package.json')).json();
    assert.equal(installed.name, name);
    assert.equal(installed.version, version);
    const response = await fetch(`${registry}/${encodeURIComponent(name)}/${version}`, {redirect:'error', signal:AbortSignal.timeout(30000)});
    assert(response.ok, `${name}@${version} unavailable`);
    const live = await response.json() as {dist: {integrity: string}; deprecated?: string};
    assert(!live.deprecated);
    assert.match(live.dist.integrity, /^sha512-/);
    assert.equal(lock.packages[name]?.[0], `${name}@${version}`);
    assert.equal(lock.packages[name]?.at(-1), live.dist.integrity);
  }
  await run(cwd, [...install, '--offline', '--frozen-lockfile']);
  assert.equal(await Bun.file(file).text(), original);
  const plan = JSON.parse(await run(cwd, [cli, 'inspect', '.', '--evaluate-config', '--target', target, '--trust-local-config', '--json']));
  assert.equal(plan.executedConfig, true);
  assert.equal(plan.result.targetId, target);
  assert.match(plan.result.planId, /^[0-9a-f]{64}$/);
  console.log(JSON.stringify({kit, target, pins, planId: plan.result.planId}));
}
