/** Build out-of-tree against a candidate, use the real workspace catalog, compare both hosts. */
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { inspect } from './inspector';
import { catalog, native, readKit, type Pin } from './kit';
import { serve } from './main';

const loop = process.argv[2] && resolve(process.argv[2]);
if (!loop) throw Error('Pass the candidate loop executable');
const work = await mkdtemp(join(tmpdir(), 'loop-inspector-'));
console.log({work});
function cli(...args: string[]) {
  const result = Bun.spawnSync([loop, ...args], {cwd: work});
  if (result.exitCode) throw Error(result.stderr.toString());
  return result.stdout.toString();
}
const pins: Pin[] = [];
for (const name of ['ready', 'requests', 'wrong', 'stuck']) {
  cli('create', name, '--template', name === 'wrong' ? 'component' : 'panel', '--yes');
  const path = `${name}/target/component.wasm`;
  const source = join(work, name, 'component/src/panel.mbt');
  if (name === 'requests') {
    await Bun.write(source, Bun.file(join(import.meta.dir, 'requests.mbt')));
    await Bun.write(join(work, name, 'cases.json'), Bun.file(join(import.meta.dir, 'requests.json')));
  }
  if (name === 'stuck') await Bun.write(source, 'pub fn diagnose(_a : UInt, _b : UInt, _c : UInt) -> String { loop 0 { n => continue n + 1 } }\n');
  const plan = JSON.parse(cli('task', 'plan', 'build', '--root', name, '--json', '--', '--offline'));
  cli('task', 'run', 'build', '--root', name, '--expect', plan.digest, '--', '--offline');
  if (name !== 'stuck') assert(JSON.parse(cli('oracle', path, '--project', name, '--cases', `${name}/cases.json`, '--json')).receipt.passed);
  const sha256 = new Bun.CryptoHasher('sha256').update(await Bun.file(join(work, path)).bytes()).digest('hex');
  pins.push({name, path, sha256});
}
const manifest = join(work,'kit.json');
await Bun.write(manifest, JSON.stringify(pins,null,2));
const entries = await readKit(manifest, work);
const tasks = await catalog(loop, '.');
const app = await inspect(tasks, entries.map(pin => native(loop, pin)));
const lines: string[] = [];
try {
  const sibling = app.snapshot().catalog;
  const [n, unavailable, requested] = app.snapshot().counts;
  lines.push(await app.handle()());
  lines.push(await app.select('ready'));
  const old = app.handle();
  await assert.rejects(app.select('wrong'), /E_PANEL_WORLD/);
  await assert.rejects(app.select('stuck'), /fuel|FUEL/);
  assert.equal(await old(), lines[1]);
  lines.push(await app.select('requests'));
  await assert.rejects(old(), /E_PANEL_REPLACED/);
  await assert.rejects(app.select('host', 2), /E_PANEL_STALE/);
  lines.push(await app.rollback());
  await assert.rejects(old(), /E_PANEL_REPLACED/);
  assert.deepEqual(app.snapshot().catalog, sibling);
  assert.equal(app.snapshot().generation, 4);
  assert.deepEqual(lines, [`${unavailable} unavailable / ${n} tasks`, `Ready: ${n-unavailable} of ${n} tasks`, `Requested operations: ${requested} across ${n} tasks`, lines[1]]);
  await Bun.write(join(work, 'native.json'), JSON.stringify({lines, ...app.snapshot()},null,2));
} finally { await app.dispose(); }
assert(app.snapshot().catalog.closed);
const server = await serve(tasks, entries);
try {
  const child = Bun.spawn(['node', join(import.meta.dir,'chrome.mjs'), server.url, work], {stdout:'inherit', stderr:'inherit'});
  if (await child.exited) throw Error('Chrome inspector failed');
} finally { await server.close(); }
