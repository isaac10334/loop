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
