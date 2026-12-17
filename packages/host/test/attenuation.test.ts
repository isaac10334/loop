import { test, expect } from 'bun:test';
import {
  createAttenuatedGrant,
  createCheckpointStore,
  createProviderSubstitutionMap,
  revokeAndJoin,
} from '../src/index.js';

test('child/fork scopes cannot widen grants and parent revoke cascades (LK-23)', () => {
  const parent = createAttenuatedGrant('root', ['read', 'preview']);
  const child = parent.attenuate('child', ['read']);
  expect(child.hasRight('read')).toBe(true);
  expect(child.hasRight('preview')).toBe(false);
  expect(() => parent.attenuate('widened', ['read', 'promote'])).toThrow(/E_GRANT_WIDENING/);
  parent.revoke();
  expect(child.revoked).toBe(true);
  expect(child.hasRight('read')).toBe(false);
});

test('inspecting or changing a request during attenuation cannot widen authority', () => {
  const root = createAttenuatedGrant('root', ['read']);
  (root.rights as Set<string>).add('promote');
  expect(root.hasRight('promote')).toBe(false);
  let reads = 0;
  const requested = ['read'];
  Object.defineProperty(requested, 0, {get: () => ++reads === 1 ? 'read' : 'promote'});
  const child = root.attenuate('once', requested);
  expect(child.hasRight('promote')).toBe(false);
  expect(child.hasRight('read')).toBe(true);
  Object.defineProperty(requested, 0, {get: () => { root.revoke(); return 'read'; }});
  expect(() => root.attenuate('late', requested)).toThrow(/E_GRANT_REVOKED/);
});

test('named provider substitution isolates draft preview from live provider', () => {
  const map = createProviderSubstitutionMap();
  map.registerLive('loop:storage/kv@0.1.0', 'prod-sqlite');
  map.substituteForDraft('loop:storage/kv@0.1.0', 'preview-memory');
  expect(map.resolveLive('loop:storage/kv@0.1.0')).toBe('prod-sqlite');
  expect(map.resolveDraft('loop:storage/kv@0.1.0')).toBe('preview-memory');
});

test('checkpoint promotion fails closed on unauthorized, stale generation, or aborted validation and resumes prior owned state', async () => {
  const root = createAttenuatedGrant('root', ['read', 'preview', 'promote']);
  const readonly = root.attenuate('preview-only', ['read', 'preview']);
  const store = createCheckpointStore(1, { count: 10, label: 'v1' });

  const draftA = store.beginDraft();
  const draftB = store.beginDraft();
  draftA.candidateState.count = 20;
  draftA.candidateState.label = 'v2';
  draftB.candidateState.count = 99;

  // Unauthorized promotion fails closed without mutating live state.
  await expect(store.promote(draftA, readonly)).rejects.toThrow(/E_UNAUTHORIZED_PROMOTION/);
  expect(store.state.count).toBe(10);

  // Failed validation resumes prior owned state intact.
  await expect(
    store.promote(draftA, root, () => {
      throw new Error('oracle gate failed');
    }),
  ).rejects.toThrow(/oracle gate failed/);
  expect(store.state.count).toBe(10);
  expect(store.generation).toBe(1);

  // Authorized promotion succeeds.
  const gen2 = await store.promote(draftA, root);
  expect(gen2).toBe(2);
  expect(store.state.count).toBe(20);

  // Stale generation fails closed without mutating live state.
  await expect(store.promote(draftB, root)).rejects.toThrow(/E_STALE_GENERATION/);
  expect(store.state.count).toBe(20);

  // Rollback restores prior owned state.
  expect(store.rollback()).toBe(1);
  expect(store.state.count).toBe(10);
});

function suspendedPromotion() {
  const root = createAttenuatedGrant('root', ['promote']);
  const grant = root.attenuate('draft', ['promote']);
  const store = createCheckpointStore(1, { count: 0 });
  const draft = store.beginDraft();
  draft.candidateState.count = 1;
  const entered = Promise.withResolvers<{ count: number }>();
  const gate = Promise.withResolvers<void>();
  const pending = store.promote(draft, grant, candidate => {
    entered.resolve(candidate);
    return gate.promise;
  });
  return { root, store, draft, pending, entered: entered.promise, resume: gate.resolve };
}

test('a competing promotion wins without a second history entry', async () => {
  const { store, root, pending, entered, resume } = suspendedPromotion();
  await entered;
  const winner = store.beginDraft();
  winner.candidateState.count = 2;
  await store.promote(winner, root);
  resume();
  await expect(pending).rejects.toThrow(/E_STALE_GENERATION/);
  expect(store.generation).toBe(2);
  expect(store.state.count).toBe(2);
  expect(store.rollback()).toBe(1);
  expect(store.state.count).toBe(0);
  expect(store.rollback()).toBeUndefined();
});

test('rollback cannot revive a suspended promotion; a fresh draft works', async () => {
  const { store, root, pending, entered, resume } = suspendedPromotion();
  await entered;
  await store.promote(store.beginDraft(), root);
  expect(store.rollback()).toBe(1);
  resume();
  await expect(pending).rejects.toThrow(/E_STALE_GENERATION/);
  expect(store.rollback()).toBeUndefined();
  expect(await store.promote(store.beginDraft(), root)).toBe(2);
});

test('parent revocation during validation prevents commit, not external I/O', async () => {
  const { store, root, draft, pending, entered, resume } = suspendedPromotion();
  await entered;
  draft.committedExternalIo.push('sent');
  root.revoke();
  resume();
  await expect(pending).rejects.toThrow(/E_GRANT_REVOKED/);
  expect(store.state.count).toBe(0);
  expect(store.generation).toBe(1);
  expect(store.rollback()).toBeUndefined();
  expect(draft.committedExternalIo).toEqual(['sent']);
});

test('only the submitted snapshot commits, independent of draft and validator aliases', async () => {
  const { store, draft, pending, entered, resume } = suspendedPromotion();
  const view = await entered;
  draft.candidateState.count = 7;
  expect(view.count).toBe(1);
  draft.candidateState = { count: 8 };
  view.count = 9;
  resume();
  expect(await pending).toBe(2);
  expect(store.state.count).toBe(1);
});

test('failed candidate clone leaves rollback history untouched', async () => {
  const store = createCheckpointStore(1, 0, value => {
    if (value < 0) throw new Error('invalid');
    return value;
  });
  const draft = store.beginDraft();
  draft.candidateState = -1;
  await expect(store.promote(draft, createAttenuatedGrant('root', ['promote']))).rejects.toThrow('invalid');
  expect(store.rollback()).toBeUndefined();
});

test('revokeAndJoin revokes grant and awaits all pending operations', async () => {
  const grant = createAttenuatedGrant('worker', ['read']);
  let finished = false;
  const op = new Promise<string>(resolve =>
    setTimeout(() => {
      finished = true;
      resolve('done');
    }, 10),
  );
  const settled = await revokeAndJoin(grant, [op]);
  expect(grant.revoked).toBe(true);
  expect(finished).toBe(true);
  expect(settled[0]?.status).toBe('fulfilled');
});
