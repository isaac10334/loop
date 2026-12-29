import { expect, test } from 'bun:test';
import { adapterReview, selectBinding } from './selection.mjs';
import { sha } from './schema';

const old = { release: sha('one'), world: 'demo:palette/client@1.0.0', profile: 'sync@1' };
const next = { ...old, release: sha('two'), world: 'demo:palette/client@2.0.0' };

test('a reviewed adapter is scoped to one direction, complete pins and source bytes', () => {
  const adapter = sha('bridge'), review = adapterReview(old, next, adapter);
  expect(selectBinding(old, { ...old })).toBe('direct');
  expect(selectBinding(old, next, adapter, review)).toBe('adapter');
  for (const offer of [next, { ...old, release: next.release }, { ...old, profile: 'other' },
    { ...old, world: next.world }]) {
    expect(() => selectBinding(old, offer)).toThrow('E_CONTRACT_SKEW');
  }
  expect(() => selectBinding(next, old, adapter, review)).toThrow('E_CONTRACT_SKEW');
  expect(() => selectBinding(old, next, sha('changed'), review)).toThrow('E_CONTRACT_SKEW');
  expect(() => selectBinding(old, { ...next, release: sha('new') }, adapter, review)).toThrow('E_CONTRACT_SKEW');
  expect(() => selectBinding({ ...old, release: '../file' }, old)).toThrow('E_CONTRACT_PIN');
});
