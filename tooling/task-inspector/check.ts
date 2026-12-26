/** Build out-of-tree against a candidate, use the real workspace catalog, compare both hosts. */
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { bindPlan } from './plan';
import { inspect } from './inspector';
import { catalog, native, readKit, type Pin } from './kit';
import { serve } from './main';
import { report, review } from './report';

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
for (const name of ['ready', 'requests', 'wrong', 'stuck', 'once', 'review']) {
  if (name === 'requests') {
    // Exercise the checked-in project without borrowing a prior build or editing the checkout.
    for (const file of ['loop.toml','cases.json','component/src/panel.mbt','component/wit/contract.wit'])
      await Bun.write(join(work,name,file), Bun.file(join(import.meta.dir,name,file)));
  } else {
    cli('create', name, '--template', name === 'wrong' ? 'component' : name === 'review' ? 'panel-group' : 'panel', '--yes');
  }
  const path = `${name}/target/component.wasm`;
  const source = join(work, name, 'component/src/panel.mbt');
  if (name === 'stuck') await Bun.write(source, 'pub fn diagnose(_a : UInt, _b : UInt, _c : UInt) -> String { loop 0 { n => continue n + 1 } }\n');
  if (name === 'once') await Bun.write(source, `let seen : Ref[Bool] = Ref::new(false)
pub fn diagnose(_a : UInt, _b : UInt, _c : UInt) -> String {
  if seen.val { loop 0 { n => continue n + 1 } }
  seen.val = true
  "First call"
}
`);
  const checked = !['once','stuck','review'].includes(name);
  const flags = checked ? ['--offline','--check-cases'] : ['--offline'];
  const plan = JSON.parse(cli('task', 'plan', 'build', '--root', name, '--json', '--', ...flags));
  const output = cli('task', 'run', 'build', '--root', name, '--expect', plan.digest, '--', ...flags);
  const sha256 = new Bun.CryptoHasher('sha256').update(await Bun.file(join(work, path)).bytes()).digest('hex');
  if (checked) {
    const {receipt} = JSON.parse(output);
    assert(receipt.passed);
    assert.equal(receipt.source.componentSha256, sha256);
  }
  if (name === 'review') {
    pins.push({name, path, sha256, children:['ready','requests']},
      {name:'excess', path, sha256, children:['ready']},
      {name:'recursive', path, sha256, children:['review','ready']},
      {name:'wider', path, sha256, children:['ready','ungranted']},
      {name:'pending', path, sha256, children:['once','ready']},
      {name:'cancel', path, sha256, children:['stuck','ready']},
      {name:'ungranted', path, sha256});
  } else pins.push({name, path, sha256});
}
const manifest = join(work,'kit.json');
await Bun.write(manifest, JSON.stringify(pins,null,2));
const kit = await readKit(manifest, work);
for (const plan of [kit.headless,kit.browser]) {
  const path = join(work, `${plan.kind}.json`);
  await Bun.write(path, JSON.stringify(plan,null,2));
  assert.equal(JSON.parse(cli('inspect','--plan',path,'--json')).result.plan.planId, plan.planId);
}
assert.throws(() => cli('oracle','review/target/component.wasm','--project','review','--cases','ready/cases.json','--json'), /E_WIT_GRANTS/);
const tasks = await catalog(loop, '.');
// Reviewed root access budget, independent of the guest and the observed counts.
const request = review(tasks, 'requests', pins.find(p => p.name === 'requests')!.sha256,
  'Requested operations: 10 across 3 tasks');
await Bun.write(join(work,'request.json'), JSON.stringify(request,null,2));
const run = (placement: string, changes = {}) => report(loop, '.', manifest, {...request,...changes}, placement);
await assert.rejects(run('automatic'), /E_REPORT_PLACEMENT/);
await assert.rejects(run('wasmtime', {catalog:'0'.repeat(64)}), /E_REPORT_STALE/);
await assert.rejects(run('chrome-worker', {sha256:'0'.repeat(64)}), /E_REPORT_PIN/);
await assert.rejects(run('wasmtime', {placement:'chrome-worker'}), /E_REPORT_STALE/);
const local = await run('wasmtime');
const worker = await run('chrome-worker');
assert.notEqual(local.planId, worker.planId);
assert.equal(local.requestSha256, worker.requestSha256);
assert.equal(local.outputSha256, worker.outputSha256);
for (const receipt of [local,worker]) {
  await assert.rejects(run(receipt.placement, {expected:'Unexpected'}), /E_REPORT_OUTPUT/);
  await Bun.write(join(work,`${receipt.placement}.json`), JSON.stringify(receipt,null,2));
}
const staged = Promise.withResolvers<void>();
const app = await inspect(tasks, bindPlan(kit.headless, kit.entries.map(pin => native(loop, pin)), 'headless'), pending => {
  if (pending === 'cancel/stuck') staged.resolve();
});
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
  for (const name of ['excess','recursive','ungranted','wider']) await assert.rejects(app.select(name), /E_PANEL_GRANTS/);
  lines.push(await app.select('review'));
  assert.equal(lines[4], `Review ${n} tasks · ${lines[1]} · ${lines[2]}`);
  assert.equal(await app.handle()(), lines[4]);
  const cancel = assert.rejects(app.select('cancel'));
  await Promise.race([staged.promise, cancel.then(() => {throw Error('child never started');})]);
  await app.cancel();
  await cancel;
  assert.equal(await app.handle()(), lines[4]);
  lines.push(await app.select('pending'));
  const previous = app.handle();
  const pending = assert.rejects(previous(), /E_PANEL_REPLACED|E_PANEL_STOPPED/);
  await app.select('host');
  await pending;
  await assert.rejects(previous(), /E_PANEL_REPLACED/);
  assert.deepEqual(app.snapshot().catalog, sibling);
  const snapshot = app.snapshot();
  assert(snapshot.events.indexOf('disposed child pending/once') >= 0);
  assert(snapshot.events.indexOf('disposed child pending/once') < snapshot.events.indexOf('disposed 6 pending'));
  await Bun.write(join(work, 'native.json'), JSON.stringify({lines, ...snapshot},null,2));
} finally { await app.dispose(); }
assert(app.snapshot().catalog.closed);
const server = await serve(tasks, kit);
try {
  const child = Bun.spawn(['node', join(import.meta.dir,'chrome.mjs'), server.url, work], {stdout:'inherit', stderr:'inherit'});
  if (await child.exited) throw Error('Chrome inspector failed');
} finally { await server.close(); }
