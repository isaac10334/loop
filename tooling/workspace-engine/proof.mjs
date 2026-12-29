// Three consumers, one binary and one set of pinned, public observations.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { proveChrome } from './chrome.mjs';
import { proveIndependent } from './independent.mjs';

const hash = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const directory = mkdtempSync(join(tmpdir(), 'loop-workspace-preview-'));
const exe = join(directory, process.platform === 'win32' ? 'loop.exe' : 'loop');
const engine = join(directory, 'engine.wasm');
const planner = join(directory, 'planner.wasm');
const catalog = join(directory, 'loop.tasks.json');
const inputs = ['package.json', 'tsconfig.json', 'site/workbench/object-panel.ts',
  'site/workbench/object-report.ts', 'site/workbench/object-report.test.ts'];

function cli(args, input = '') {
  const result = spawnSync(exe, args, {
    cwd: directory, input, encoding: 'utf8', timeout: 30_000, windowsHide: true,
    env: { ...process.env, PATH: directory, LOOP_HOST_SOURCE: '' },
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

function json(args, input) {
  const result = cli(args, input);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function selection() {
  const node = (id, paths, deps = []) => ({ id, deps, kind: id === 'root' ? 'root-config' : 'package',
    files: Object.fromEntries(paths.map(path => [path, hash(readFileSync(join(directory, path)))])) });
  return JSON.stringify({
    workspace: { format: 'loop-meta-graph-v1', workspaceId: 'loop', nodes: {
      root: node('root', inputs.slice(0, 2)),
      report: node('report', inputs.slice(2), ['root']),
      unrelated: { id: 'unrelated', deps: [], kind: 'package', files: { 'README.md': hash(readFileSync('README.md')) } },
    } },
    selectedNodes: ['report'],
  });
}

function mutate(query, field, change) {
  const doc = JSON.parse(query[field]);
  change(doc);
  const updated = JSON.stringify(doc);
  const pin = field === 'selection' ? 'revision' : field + 'Revision';
  return { ...query, [field]: updated, [pin]: hash(updated) };
}

try {
  copyFileSync(resolve(process.argv[2] ?? 'target/debug/loop.exe'), exe);
  copyFileSync(resolve(process.argv[3] ?? 'target/workspace-engine.wasm'), engine);
  copyFileSync('contracts/workspace-dag/repo-dag-planner/target/wasm32-wasip2/release/loop_repo_dag_planner.wasm', planner);
  copyFileSync('loop.tasks.json', catalog);
  mkdirSync(join(directory, 'site/workbench'), { recursive: true });
  for (const path of inputs) copyFileSync(path, join(directory, path));
  const bytes = readFileSync(engine), sha256 = hash(bytes);
  // Preserve the actual preview export. Add only an unreferenced import that
  // a translator may optimize away, and require denial before translation.
  const wat = execFileSync('wasm-tools', ['print'], { input: bytes, encoding: 'utf8', maxBuffer: 32 << 20 });
  const denied = execFileSync('wasm-tools', ['parse'], {
    input: wat.trimEnd().slice(0, -1) + '(import "clock" (func (result u64))))', maxBuffer: 8 << 20,
  });
  const world = data => execFileSync('wasm-tools', ['component', 'wit'], { input: data, encoding: 'utf8' }).replace(/\s+/g, ' ');
  assert.equal(world(denied).replace('import clock: func() -> u64; ', ''), world(bytes));
  const bad = join(directory, 'denied.wasm');
  writeFileSync(bad, denied);
  const plannerPin = hash(readFileSync(planner));
  const plannerArgs = ['--planner', planner, '--planner-sha256', plannerPin, '--js-runtime', 'bun-workbench'];
  const legacy = json(['plan', '--json', '--inputs', ...plannerArgs]);
  const catalogCheck = json(['task', 'list', '--json']).tasks.find(t => t.id === 'check');
  assert.equal(catalogCheck.provider, 'local:dag-check@1');
  assert.deepEqual(catalogCheck.grants, []);
  const capture = ['task', 'capture', 'check', ...plannerArgs, '--profile', 'bun'];
  const lock = join(directory, 'Cargo.lock');
  for (const linked of [false, true]) {
    if (linked) linkSync(planner, lock);
    else writeFileSync(lock, Buffer.alloc(1024 * 1024 + 1));
    const refusal = cli(capture, selection());
    assert.notEqual(refusal.status, 0);
    assert.equal(refusal.stdout, '');
    assert.match(refusal.stderr, /E_TASK_INPUT: Cargo\.lock/);
    unlinkSync(lock);
  }
  const query = json(capture, selection());
  assert.equal(query.catalogRevision, hash(readFileSync(catalog)));
  assert.equal(JSON.parse(query.graph).planner, plannerPin);
  const original = readFileSync(join(directory, inputs[3]));
  writeFileSync(join(directory, inputs[3]), Buffer.concat([original, Buffer.from('\n// local edit\n')]));
  const edited = selection();
  writeFileSync(join(directory, inputs[3]), original);
  const vectors = [
    [query, 'planned'],
    [{ ...query, selection: edited }, 'stale-revision'],
    [{ ...query, task: 'missing' }, 'missing-task'],
    [{ ...query, profiles: [] }, 'missing-capability'],
    [mutate(query, 'graph', doc => { doc.graph.tasks[0].networkAllowed = true; }), 'missing-capability'],
    [mutate(query, 'graph', doc => { doc.graph.tasks[0].deps = [doc.graph.tasks[0].id]; }), 'cycle'],
    [mutate(query, 'selection', doc => { doc.selectedNodes = ['root']; }), 'incomplete-selection'],
    [mutate(query, 'graph', doc => { doc.provider = 'local:dag-verify@1'; }), 'wrong-provider'],
    [{ ...query, catalogRevision: hash('old catalog') }, 'stale-revision'],
    [{ ...query, catalog: query.catalog + ' ' }, 'stale-revision'],
    [{ ...query, graphRevision: hash('old planner') }, 'stale-revision'],
    [{ ...query, selection: edited, revision: hash(edited) }, 'planned'],
  ];
  const queries = vectors.map(([q]) => q);
  function native(request) {
    const result = cli(['task', 'preview', '--engine', engine, '--sha256', sha256], JSON.stringify(request));
    assert.ok(result.stdout, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(result.status === 0, reply.tag === 'planned', result.stderr);
    return reply;
  }
  const actual = queries.map(native);
  for (const [i, [, expected]] of vectors.entries()) {
    if (expected === 'planned') assert.equal(actual[i].tag, expected);
    else assert.deepEqual(actual[i], { tag: 'refused', val: expected });
  }
  const receipt = actual[0].val;
  assert.deepEqual(JSON.parse(receipt.plan), legacy.plan);
  assert.deepEqual(JSON.parse(receipt.view).resolvedNodes, ['report', 'root']);
  assert.deepEqual(JSON.parse(receipt.inputs), { 'workbench-report-tests': JSON.parse(receipt.view).files });
  assert.deepEqual(Object.keys(JSON.parse(receipt.view).files).sort(), [...inputs].sort());
  assert.equal(actual.at(-1).val.plan, receipt.plan);
  assert.notEqual(actual.at(-1).val.inputs, receipt.inputs);
  assert.notEqual(actual.at(-1).val.fingerprint, receipt.fingerprint);
  for (const [file, pin, failure] of [[bad, hash(denied), /import-free/], [engine, hash('other'), /digest mismatch/]]) {
    const result = cli(['task', 'preview', '--engine', file, '--sha256', pin], JSON.stringify(query));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, failure);
  }
  writeFileSync(catalog, query.catalog + '\n');
  assert.deepEqual(native(query), { tag: 'refused', val: 'stale-revision' });
  writeFileSync(catalog, query.catalog);
  assert.deepEqual(native(query), actual[0]);
  assert.equal(existsSync(join(directory, 'out')), false);
  const bundle = { bytes, sha256, queries, directory, denied };
  assert.deepEqual(proveIndependent(bundle), actual);
  assert.deepEqual(await proveChrome(bundle), actual);
  console.log(JSON.stringify({ engine: sha256, planner: plannerPin, cli: hash(readFileSync(exe)),
    catalog: query.catalogRevision, revision: query.revision, graph: legacy.plan.graphDigest,
    fingerprint: receipt.fingerprint, edited: actual.at(-1).val.fingerprint,
    vectors: vectors.map(([, expected]) => expected), consumers: ['relocated CLI', 'Wasmtime CLI', 'offline Chrome twice'] }));
} finally {
  rmSync(directory, { recursive: true, maxRetries: 5, retryDelay: 200 });
}
