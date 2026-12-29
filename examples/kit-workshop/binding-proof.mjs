// Trusted setup inspects Components and bundles the public host. Only JSON
// crosses into discovery. Neither target's application or plugin is loaded.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { previewProviderBindings } from '@loop-kit/host';
import { fixture } from './binding-fixture.mjs';

assert.equal(process.argv.length, 5, 'Pass loop CLI, provider-pair output and measure-provider output');
const [cli, pair, directory] = process.argv.slice(2).map(path => resolve(path));
const { PLAYWRIGHT_MODULE, CHROME_EXECUTABLE } = process.env;
const { chromium } = await import(PLAYWRIGHT_MODULE ? pathToFileURL(resolve(PLAYWRIGHT_MODULE)).href : 'playwright');
const options = { windowsHide: true, encoding: 'utf8', timeout: 30_000, maxBuffer: 8 << 20 };

function bundle() {
  const scratch = mkdtempSync(join(tmpdir(), 'loop-binding-'));
  try {
    const entry = join(scratch, 'entry.mjs');
    const host = fileURLToPath(import.meta.resolve('@loop-kit/host')).replaceAll('\\', '/');
    writeFileSync(entry, `import { previewProviderBindings } from ${JSON.stringify(host)};
      globalThis.preview = previewProviderBindings;`, { flag: 'wx' });
    return execFileSync('bun', ['build', entry, '--target=browser', '--format=iife'], options);
  } finally {
    rmSync(scratch, { recursive: true });
  }
}

function app(kit, language) {
  const target = JSON.parse(readFileSync(join(pair, kit + '-plan.json')));
  assert.equal(target.kit.id, 'loop:kit/' + kit);
  return fixture({ target, language, directory });
}

const desktop = app('native', 'rust');
const web = app('browser', 'typescript');
assert.notEqual(desktop.target.planId, web.target.planId);
const provider = (request, key) => request.providers.find(p => p.key === key);
const slot = (request, key) => request.slots.find(s => s.key === key);
const pin = ({ key, artifact }) => ({ key, artifact });

// A synthetic back edge changes declarations and observations together so
// the graph walk reaches the cycle instead of failing the evidence check.
function cycle(request) {
  const { contract } = slot(request, 'reports');
  provider(request, 'rust').imports.push(contract);
  request.observed.find(p => p.key === 'rust').imports.push(contract);
  request.slots.push({
    importer: 'rust', key: 'back', contract, kind: 'single', selector: null,
    choices: [pin(provider(request, 'first'))],
  });
}

const probes = [
  ['implicit ambiguity', 'E_BINDING_AMBIGUOUS', r => { slot(r, 'scale').choices = []; }],
  ['cycle', 'E_BINDING_CYCLE', cycle],
  ['incomplete closure', 'E_BINDING_SLOT', r => { r.slots = r.slots.filter(s => s.importer !== 'second'); }],
  ['cross-app approval', 'E_BINDING_GRANT', r => { r.approved[0].recipient = web.target.planId; }],
  ['stale approval', 'E_BINDING_GRANT', r => { r.approved[0].artifact = provider(r, 'second').artifact; }],
  ['stale lock', 'E_BINDING_PIN', r => { slot(r, 'scale').choices[0].artifact = provider(r, 'typescript').artifact; }],
  ['wider rights', 'E_BINDING_GRANT', r => { provider(r, 'first').rights.push('write'); }],
  ['unknown route', 'E_BINDING_CONTRACT', r => { slot(r, 'route').selector = 'remote'; }],
  ['wrong target', 'E_BINDING_TARGET', r => { provider(r, 'rust').target = web.target.kind; }],
  ['wrong host', 'E_BINDING_TARGET', r => { provider(r, 'status').host = 'development'; }],
  ['wrong service', 'E_BINDING_CONTRACT', r => { slot(r, 'status').selector = 'other'; }],
  ['version range', 'E_BINDING_SCHEMA', r => {
    const range = 'sample:measure/scale@>=1.0.0';
    for (const p of [...r.providers, ...r.observed]) {
      if (p.key === 'rust') p.exports = [range];
      if (p.key === 'first' || p.key === 'second') p.imports = [range];
    }
    for (const s of r.slots) if (s.key === 'scale') s.contract = range;
  }],
  ['fallback', 'E_BINDING_SCHEMA', r => { slot(r, 'scale').fallback = 'typescript'; }],
  ['plugin drift', 'E_BINDING_TARGET', r => { provider(r, 'status').identity.version = '2.0.0'; }],
  ['hidden import', 'E_BINDING_OBSERVATION', r => { provider(r, 'first').imports = []; }],
];

const script = bundle();
const browser = await chromium.launch(CHROME_EXECUTABLE ? { executablePath: CHROME_EXECUTABLE } : { channel: 'chrome' });
try {
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block' });
  const requests = [];
  page.on('request', request => requests.push(request.url()));
  await page.addScriptTag({ content: script });

  async function compare(label, request, denial) {
    const input = JSON.stringify(request);
    const native = spawnSync(cli, ['assembly', 'bindings'], { ...options, input });
    if (native.error) throw native.error;
    assert.equal(native.signal, null, label);
    const chrome = await page.evaluate(data => {
      try { return { report: globalThis.preview(data) }; }
      catch (error) { return { code: error.code, message: error.message }; }
    }, JSON.parse(input));
    if (denial) {
      assert(native.status > 0, label);
      assert.equal(native.stdout.trim(), '', label);
      assert.equal(native.stderr.match(/\bE_[A-Z0-9_]+\b/)?.[0], denial, label + ' ' + native.stderr);
      assert.equal(chrome.code, denial, label);
      assert.throws(() => previewProviderBindings(JSON.parse(input)), { code: denial, message: chrome.message }, label);
      return;
    }
    assert.equal(native.status, 0, label + ' ' + native.stderr);
    const report = previewProviderBindings(JSON.parse(input));
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.activated, false);
    assert.deepEqual(chrome.report, report, label);
    assert.deepEqual(JSON.parse(native.stdout), report, label);
    return report;
  }

  const results = [];
  for (const [request, leaf, replacement] of [[desktop, 'rust', 'typescript'], [web, 'typescript', 'rust']]) {
    const initial = await compare(leaf, request);
    const { state } = initial;
    assert.equal(state.root, request.root);
    assert.equal(initial.order.at(-1), request.root);
    assert.equal(initial.order.filter(key => key === leaf).length, 1);
    assert(!initial.order.includes(replacement));
    assert.equal(state.locks.length, request.slots.length);
    for (const { importer, key, choices } of request.slots) {
      const lock = state.locks.find(l => l.importer === importer && l.slot === key);
      assert.deepEqual(lock.providers, choices);
      for (const choice of choices) {
        const index = initial.order.indexOf(choice.key);
        assert(index >= 0 && index < initial.order.indexOf(importer));
      }
    }
    const approved = request.approved.toSorted((a, b) => a.importer.localeCompare(b.importer));
    assert.deepEqual(initial.grantDelta, { added: approved, removed: [] });
    assert.deepEqual(state.grants, approved);
    const repeat = await compare('repeat', { ...request, previous: state });
    assert.equal(repeat.action, 'unchanged');
    assert.deepEqual(repeat.state, state);
    assert.deepEqual(repeat.lockDelta, []);
    const next = structuredClone(request);
    next.previous = state;
    for (const s of next.slots) {
      if (s.key === 'scale') s.choices = [pin(provider(next, replacement))];
    }
    const upgrade = await compare('upgrade', next);
    assert.equal(upgrade.action, 'live');
    assert.notEqual(upgrade.planId, initial.planId);
    assert(upgrade.order.includes(replacement) && !upgrade.order.includes(leaf));
    const changes = ['first', 'second'].map(importer => ({
      importer, slot: 'scale', before: [pin(provider(request, leaf))], after: [pin(provider(request, replacement))],
    }));
    assert.deepEqual(upgrade.lockDelta, changes);
    const combined = structuredClone(next);
    slot(combined, 'reports').kind = 'pipeline';
    const changedRules = await compare('slot rule plus leaf swap', combined);
    assert.equal(changedRules.action, 'restart');
    assert.deepEqual(changedRules.lockDelta, changes);
    const rollback = await compare('rollback', { ...request, previous: upgrade.state });
    assert.equal(rollback.action, 'live');
    assert.deepEqual(rollback.state, state);
    assert.deepEqual(rollback.lockDelta, changes.map(({ importer, slot, before, after }) =>
      ({ importer, slot, before: after, after: before })));
    for (const change of [repeat, upgrade, rollback]) {
      assert.deepEqual(change.grantDelta, { added: [], removed: [] });
    }
    const reduced = structuredClone(request);
    provider(reduced, 'first').rights = [];
    reduced.approved = reduced.approved.filter(g => g.importer !== 'first');
    const restart = await compare('drop grant', { ...reduced, previous: state });
    assert.equal(restart.action, 'restart');
    assert.deepEqual(restart.grantDelta, { added: [], removed: approved.filter(g => g.importer === 'first') });
    assert.deepEqual(restart.lockDelta, []);
    const rebuild = await compare('runtime change', {
      ...request, previous: state, runtime: { ...request.runtime, version: '2.0.0' },
    });
    assert.equal(rebuild.action, 'rebuild');
    assert.deepEqual(rebuild.grantDelta, { added: [], removed: [] });
    assert.deepEqual(rebuild.lockDelta, []);
    results.push({ target: request.target.targetId, leaf, initial, repeat, upgrade, changedRules, rollback, restart, rebuild });
  }
  for (const [label, denial, mutate] of probes) {
    const request = structuredClone(desktop);
    mutate(request);
    await compare(label, request, denial);
  }
  assert.deepEqual(requests, []);
  console.log(JSON.stringify({ chrome: browser.version(), results, denials: probes.map(([label]) => label) }));
} finally {
  await browser.close();
}
