import { expect, test } from 'bun:test';
import {
  extractHostConfig, headless, HostPlanError, previewProviderBindings, resolveHostPlan,
  type BindingRequest, type ProviderOffer,
} from '../src/index.js';

const digest = (hex: string) => 'sha256:' + hex.repeat(64);
const contract = 'example:time/clock@1.0.0';

function fixture(artifact = digest('c'), rights: string[] = [], lock = 'd'): BindingRequest {
  const kit = headless();
  const application = { specifier: './app.ts', export: 'start' };
  const config = extractHostConfig({
    schemaVersion: 1, source: { manifest: './loop.package.json' },
    targets: [{ id: 'bot', kit, application, plugins: [{
      apiVersion: 1, key: 'audit', identity: { id: 'example:plugin/audit', version: '1.0.0' },
      targets: ['headless'], runtime: [], prepare() { throw Error('Unexpected activation'); },
    }] }],
  });
  const target = resolveHostPlan(config, {
    modules: [{ ...kit.coordinator, sha256: 'a'.repeat(64) }, { ...application, sha256: 'b'.repeat(64) }],
    sourceSnapshotDigest: digest('e'), configDigest: 'f'.repeat(64),
    lockDigests: [{ path: 'bun.lock', sha256: lock.repeat(64) }], toolchain: [], provenance: {},
  });
  const common = {
    target: target.kind, host: 'application', profile: target.profile, routes: [], origin: 'local', trust: 'reviewed',
    lockDigest: digest('d'),
  };
  const pin = { key: 'clock', artifact };
  const providers: ProviderOffer[] = [
    { ...common, key: 'app', kind: 'application', artifact: 'sha256:' + target.application.sha256,
      identity: { id: 'example:app/bot', version: '1.0.0' }, imports: [contract], exports: [], rights: [] },
    { ...common, ...pin, kind: 'component', stateless: true, identity: { id: 'example:provider/clock', version: '1.0.0' },
      imports: [], exports: [contract], rights },
  ];
  return {
    schemaVersion: 1, developmentHost: 'editor', target, root: 'app', providers,
    runtime: { id: 'example:runtime/local', version: '1.0.0' },
    observed: providers.map(({ key, artifact, imports, exports }) => ({ key, artifact, imports, exports })),
    slots: [{ importer: 'app', key: 'time', contract, kind: 'single', choices: [pin] }],
    approved: rights.map(right => ({ recipient: target.planId, importer: pin.key, artifact, right })),
  };
}

function denied(request: BindingRequest, code: string) {
  try {
    previewProviderBindings(request);
  } catch (error) {
    expect(error).toBeInstanceOf(HostPlanError);
    expect(error).toMatchObject({ code });
    return;
  }
  throw Error(`Expected ${code}`);
}

test('headless review is inert and independent of inventory order', () => {
  const request = fixture();
  const review = previewProviderBindings(request);
  expect(review.activated).toBe(false);
  expect(review.state.targetPlanId).toBe(request.target.planId);
  expect(review.order).toEqual(['clock', 'app']);
  expect(review.state.locks).toEqual([{ importer: 'app', slot: 'time', providers: request.slots[0]!.choices }]);
  expect(previewProviderBindings({
    ...request, providers: [...request.providers].reverse(), observed: [...request.observed].reverse(),
  })).toEqual(review);
  let reads = 0;
  denied({ ...request, get root() { reads++; return 'app'; } }, 'E_DATA_ACCESSOR');
  expect(reads).toBe(0);
});

test('a changed pin, inherited rights and edited prior state fail closed', () => {
  const request = fixture(digest('c'), ['time.read']);
  const previous = previewProviderBindings(request).state;
  denied({ ...request, slots: fixture(digest('a')).slots }, 'E_BINDING_PIN');
  denied({ ...request, approved: [{ ...request.approved[0]!, importer: 'app' }] }, 'E_BINDING_GRANT');
  denied({ ...request, previous: { ...previous, grants: [] } }, 'E_BINDING_STALE');
  expect(previewProviderBindings({ ...request, previous }).state).toEqual(previous);
});

test('review distinguishes a live swap from changed authority and build inputs', () => {
  const request = fixture();
  const previous = previewProviderBindings(request).state;
  const same = previewProviderBindings({ ...request, previous });
  expect(same.action).toBe('unchanged');
  expect(same.lockDelta).toEqual([]);
  expect(same.grantDelta).toEqual({ added: [], removed: [] });

  const replacement = fixture(digest('a'));
  const swap = previewProviderBindings({ ...replacement, previous });
  expect(swap.action).toBe('live');
  const changedRules = [{ ...replacement.slots[0]!, kind: 'collection' as const }];
  expect(previewProviderBindings({ ...replacement, previous, slots: changedRules }).action).toBe('restart');
  expect(previewProviderBindings({
    ...replacement, previous, slots: changedRules, runtime: { ...request.runtime, version: '2.0.0' },
  }).action).toBe('rebuild');
  const stateful = replacement.providers.map(p => ({ ...p, stateless: false }));
  expect(previewProviderBindings({ ...replacement, providers: stateful, previous }).action).toBe('restart');
  expect(swap.rollback).toBe(previous.digest);
  expect(swap.lockDelta).toEqual([{
    importer: 'app', slot: 'time', before: request.slots[0]!.choices, after: replacement.slots[0]!.choices,
  }]);
  const privileged = fixture(digest('c'), ['time.read']);
  const restart = previewProviderBindings({ ...privileged, previous });
  expect(restart.action).toBe('restart');
  expect(restart.grantDelta).toEqual({ added: privileged.approved, removed: [] });
  expect(previewProviderBindings({ ...fixture(digest('c'), [], 'a'), previous }).action).toBe('rebuild');
});

test('reordering existing pipeline providers still accounts for their lifetimes', () => {
  for (const [kind, action] of [['cargo', 'rebuild'], ['npm', 'rebuild'], ['component', 'restart']] as const) {
    const request = fixture();
    const [root, first] = request.providers;
    const second: ProviderOffer = { ...first!, key: 'second', artifact: digest('b'), kind, stateless: false };
    const pins = [first!, second].map(({ key, artifact }) => ({ key, artifact }));
    const inputs = {
      ...request, providers: [root!, first!, second],
      observed: [...request.observed, { key: second.key, artifact: second.artifact, imports: [], exports: [contract] }],
    };
    const slot = { ...request.slots[0]!, kind: 'pipeline' as const };
    const previous = previewProviderBindings({ ...inputs, slots: [{ ...slot, choices: pins }] }).state;
    const result = previewProviderBindings({ ...inputs, previous, slots: [{ ...slot, choices: [...pins].reverse() }] });
    expect(result.action).toBe(action);
  }
});
