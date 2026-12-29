import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { api as scale, digest } from '../measure-provider/browser.mjs';

const reports = 'sample:workshop/reports@1.0.0';
const transforms = 'sample:workshop/transforms@1.0.0';
const route = 'sample:workshop/route@1.0.0';
const identity = key => ({ id: 'sample:workshop/' + key, version: '1.0.0' });

// Forward the actual scale signature. Even instantiation during discovery would trap.
function canary(exports) {
  return `(component
    (import "${scale}" (instance $scale
      (export "double" (func (param "value" u32) (result (result u32 (error u32)))))))
    (core module $trap (func $fail unreachable) (start $fail))
    (core instance (instantiate $trap))
    (alias export $scale "double" (func $double))
    (instance $forward (export "double" (func $double)))
    ${exports.map(name => `(export "${name}" (instance $forward))`).join('\n')})`;
}

function inspect(tool, bytes) {
  tool(['validate'], bytes);
  const wit = JSON.parse(tool(['component', 'wit', '--json'], bytes));
  assert.equal(wit.worlds.length, 1);
  function contracts(direction) {
    return Object.values(wit.worlds[0][direction]).map(item => {
      const iface = wit.interfaces[item.interface.id];
      const [name, version] = wit.packages[iface.package].name.split('@');
      assert.deepEqual(Object.keys(iface.functions), ['double']);
      const fn = iface.functions.double;
      assert.deepEqual(fn.params, [{ name: 'value', type: 'u32' }]);
      assert.deepEqual(wit.types[fn.result].kind, { result: { ok: 'u32', err: 'u32' } });
      return `${name}/${iface.name}@${version}`;
    }).sort();
  }
  return { artifact: digest(bytes), imports: contracts('imports'), exports: contracts('exports') };
}

export function fixture({ target, directory, language, wasmTools = 'wasm-tools' }) {
  assert(['rust', 'typescript'].includes(language));
  const tool = (args, input) => execFileSync(wasmTools, args, {
    input, windowsHide: true, timeout: 30000, maxBuffer: 256 << 10,
  });
  const manifest = readFileSync(join(directory, 'artifacts.json'));
  const pins = JSON.parse(manifest);
  const plugin = target.plugins.find(p => p.identity.id === 'example:provider/status');
  const contribution = plugin.contributions.find(c => c.key === 'status/provider');
  const [offer] = contribution.provides;
  assert.equal(contribution.provides.length, 1);
  assert.deepEqual(contribution.requires, []);
  assert.equal(offer.kind, 'provider');
  assert.equal(offer.host, contribution.host);
  assert.equal(offer.serviceId, 'main');
  assert.equal(offer.id, 'example:hello/status');
  const status = `${offer.id}@${offer.version}`;

  const providers = [], observed = [];
  function add(key, kind, facts, overrides = {}) {
    observed.push({ key, ...structuredClone(facts) });
    providers.push({
      key, kind, identity: identity(key), profile: { ...target.profile }, target: target.kind, host: contribution.host,
      origin: 'local', trust: 'reviewed', lockDigest: 'sha256:' + target.planId,
      service: null, routes: [], rights: [], ...facts, ...overrides,
    });
  }
  // Application slots are workshop policy. The starter's JS has no Component world.
  add('app', 'application', {
    artifact: 'sha256:' + target.application.sha256, imports: [status, reports, transforms, route], exports: [],
  });
  add('status', 'trusted-plugin', {
    artifact: 'sha256:' + contribution.entry.sha256, imports: [], exports: [status],
  }, { identity: { ...plugin.identity }, service: offer.serviceId });

  for (const key of ['rust', 'typescript']) {
    const bytes = readFileSync(join(directory, key + '.wasm'));
    assert.equal(digest(bytes), pins[key].sha256);
    const facts = inspect(tool, bytes);
    assert.deepEqual(facts.imports, []);
    assert.deepEqual(facts.exports, [scale]);
    add(key, 'component', facts, { stateless: true, lockDigest: digest(manifest) });
  }
  const approved = [];
  for (const key of ['first', 'second']) {
    const exports = key === 'first' ? [reports, route, transforms] : [reports, transforms];
    const source = canary(exports);
    const facts = inspect(tool, tool(['parse'], source));
    assert.deepEqual(facts.imports, [scale]);
    assert.deepEqual(facts.exports, exports);
    add(key, 'component', facts, {
      lockDigest: digest(source), routes: key === 'first' ? ['local'] : [], rights: ['scale'],
    });
    approved.push({ recipient: target.planId, importer: key, artifact: facts.artifact, right: 'scale' });
  }
  function slot(importer, key, contract, kind, keys, selector = null) {
    const choices = keys.map(key => ({ key, artifact: providers.find(p => p.key === key).artifact }));
    return { importer, key, contract, kind, selector, choices };
  }
  return {
    schemaVersion: 1, developmentHost: 'workshop', target, root: 'app',
    runtime: { id: 'sample:runtime/review', version: '1.0.0' },
    providers, observed, approved, previous: null,
    slots: [
      slot('app', 'status', status, 'named', ['status'], offer.serviceId),
      slot('app', 'reports', reports, 'collection', ['second', 'first']),
      slot('app', 'transforms', transforms, 'pipeline', ['first', 'second']),
      slot('app', 'route', route, 'routed', ['first'], 'local'),
      slot('first', 'scale', scale, 'single', [language]),
      slot('second', 'scale', scale, 'single', [language]),
    ],
  };
}
