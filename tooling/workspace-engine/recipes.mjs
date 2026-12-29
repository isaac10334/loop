// A planner lives outside both projects. Each catalog selects its independently
// reviewed graph, but gives it a local name and a different source closure.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hash, mutate, withClock } from './vectors.mjs';
import { proveChrome } from './chrome.mjs';
import { proveIndependent } from './independent.mjs';

const [directory, planner, engine] = process.argv.slice(2);
const exe = join(directory, 'loop.exe'), bytes = readFileSync(engine), sha256 = hash(bytes);
const recipe = {
  plannerSha256: hash(readFileSync(planner)),
  graphDigest: 'sha256:d9bb4d34d5d0ea6c5ae8ba32a4e83308e39b96f34aaf89f9796f23b4b02eefb1',
  runtime: 'bun', inputs: ['package.json', 'src'],
};
const args = ['--planner', planner, '--planner-sha256', recipe.plannerSha256, '--js-runtime', recipe.runtime];

function cli(cwd, argv, input = '', refused = false) {
  const result = spawnSync(exe, argv, { input, cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 4 << 20,
    windowsHide: true, env: { ...process.env, PATH: directory, LOOP_HOST_SOURCE: '' } });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  assert.equal(result.status === 0, !refused, result.stderr);
  return JSON.parse(result.stdout);
}

const vectors = [];
function project(alias) {
  const root = join(directory, alias);
  mkdirSync(root);
  mkdirSync(join(root, 'src'));
  const files = {
    'package.json': '{"private":true,"type":"module"}',
    'src/index.ts': "export const label = '" + alias + "';",
    'src/suite.test.ts': "import {test,expect} from 'bun:test';import {label} from './index';" +
      "test('project',()=>expect(label).toBe('" + alias + "'));",
  };
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  writeFileSync(join(root, 'loop.config.ts'), "throw Error('must not evaluate project configuration');");
  const catalog = { version: 1, tasks: [{ id: 'review', provider: 'local:dag-check@1', aliases: [alias], recipe }] };
  writeFileSync(join(root, 'loop.tasks.json'), JSON.stringify(catalog));
  const listing = cli(root, ['task', 'list', '--json']);
  const selected = listing.tasks.find(row => row.id === alias);
  assert.equal(selected.aliasOf, 'review');
  assert.deepEqual(selected.recipe, recipe);
  assert.deepEqual(selected.grants, []);
  const expected = cli(root, ['plan', ...args, '--inputs', '--changed', 'src/index.ts', '--json']);
  assert.equal(expected.plan.graphDigest, recipe.graphDigest);
  const hashes = Object.fromEntries(Object.entries(files).map(([path, text]) => [path, hash(text)]));
  const selection = JSON.stringify({
    workspace: { format: 'loop-meta-graph-v1', workspaceId: alias, nodes: {
      project: { id: 'project', kind: 'package', deps: [], files: hashes },
      private: { id: 'private', kind: 'package', deps: [], files: { 'unrelated.txt': hash('not selected') } },
    } }, selectedNodes: ['project'],
  });
  const query = cli(root, ['task', 'capture', alias, ...args, '--profile', 'bun'], selection);
  assert.equal(JSON.parse(query.graph).runtime, recipe.runtime);
  const receipt = q => cli(root, ['task', 'preview', '--engine', engine, '--sha256', sha256], JSON.stringify(q));
  const named = receipt(query), direct = receipt({ ...query, task: 'review' });
  assert.equal(named.tag, 'planned');
  assert.equal(named.val.plan, direct.val.plan);
  assert.notEqual(named.val.fingerprint, direct.val.fingerprint);
  assert.deepEqual(JSON.parse(named.val.plan), expected.plan);
  assert.deepEqual(JSON.parse(named.val.inputs), { examples: { ...hashes, src: 'directory' } });
  assert.deepEqual(JSON.parse(named.val.view).resolvedNodes, ['project']);
  vectors.push([query, named], [{ ...query, task: 'review' }, direct]);
  return { root, query, named };
}

const a = project('catalog'), b = project('notes');
assert.equal(a.named.val.plan, b.named.val.plan);
assert.notEqual(a.named.val.inputs, b.named.val.inputs);
assert.notEqual(a.named.val.fingerprint, b.named.val.fingerprint);
for (const [edit, reason] of [
  [g => { g.graph.tasks[0].deps = ['examples']; }, 'cycle'],
  [g => { g.graph.tasks[0].inputs.push('secret.txt'); }, 'incomplete-selection'],
  [g => { g.graph.tasks[0].args.push('--watch'); }, 'stale-revision'],
  [g => { g.planner = hash('substitution'); }, 'wrong-provider'],
  [g => { g.runtime = 'other'; }, 'wrong-provider'],
]) {
  // Give the edited envelope a fresh transport digest. The independent
  // project declaration must still reject the changed operation.
  let q = mutate(a.query, 'graph', edit);
  if (reason === 'incomplete-selection') {
    // The file is present in the selection. Only the recipe omits this root.
    q = mutate(q, 'selection', doc => {
      doc.workspace.nodes.project.files['secret.txt'] = hash('available but undisclosed');
    });
  }
  const reply = cli(a.root, ['task', 'preview', '--engine', engine, '--sha256', sha256], JSON.stringify(q), true);
  assert.deepEqual(reply, { tag: 'refused', val: reason });
  vectors.push([q, reply]);
}
// A real planner emits a valid graph whose description overflows the wire
// envelope. Neither capture nor native review may proceed with that graph.
const limit = join(directory, 'limit'), large = join(directory, 'oversize.wasm');
mkdirSync(limit);
const largePin = hash(readFileSync(large));
const oversized = ['--planner', large, '--planner-sha256', largePin, '--js-runtime', 'bun'];
const largePlan = cli(limit, ['plan', ...oversized, '--json']);
assert.equal(largePlan.plan.tasks.examples.description.length, 1024 * 1024);
writeFileSync(join(limit, 'loop.tasks.json'), JSON.stringify({
  version: 1, tasks: [{ id: 'review', provider: 'local:dag-check@1',
    recipe: { ...recipe, plannerSha256: largePin, graphDigest: largePlan.plan.graphDigest } }],
}));
const captured = spawnSync(exe, ['task', 'capture', 'review', ...oversized], {
  cwd: limit, input: a.query.selection, encoding: 'utf8', timeout: 30_000, windowsHide: true,
});
assert.notEqual(captured.status, 0);
assert.equal(captured.stdout, '');
assert.match(captured.stderr, /E_TASK_INPUT: preview graph refused .Limit./);
const native = cli(limit, ['task', 'plan', 'review', '--json', '--', ...oversized,
  '--manifest', 'absent', '--changed', 'src/index.ts', '--cache-dir', a.root], '', true);
assert.equal(native.diagnostics[0].code, 'E_TASK_RECIPE');
assert.match(native.diagnostics[0].message, /Limit/);

// A v1 capture can still open a user-selected link. Creating file symlinks
// requires an optional privilege on Windows, so state that limit explicitly.
const legacy = join(directory, 'legacy'), linked = join(directory, 'linked.wasm');
mkdirSync(legacy);
writeFileSync(join(legacy, 'loop.tasks.json'), JSON.stringify({
  version: 1, tasks: [{ id: 'review', provider: 'local:dag-check@1' }],
}));
try { symlinkSync(planner, linked, 'file'); }
catch (error) {
  if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
  console.log('Legacy file symlink creation unavailable on this Windows host');
}
if (existsSync(linked)) {
  const q = cli(legacy, ['task', 'capture', 'review', '--planner', linked, ...args.slice(2)], a.query.selection);
  assert.equal(JSON.parse(q.graph).planner, recipe.plannerSha256);
}
const bundle = { directory, bytes, sha256, denied: withClock(bytes), queries: vectors.map(([q]) => q) };
const expected = vectors.map(([, reply]) => reply);
assert.deepEqual(proveIndependent(bundle), expected);
assert.deepEqual(await proveChrome(bundle), expected);
for (const { root } of [a, b]) assert(!existsSync(join(root, 'out')));
console.log(JSON.stringify({ engine: sha256, recipe, replies: expected.length,
  fingerprints: [a.named.val.fingerprint, b.named.val.fingerprint] }));
