import { test, expect } from 'bun:test';
import { current, preview, rebase } from './preview.js';
import { initial, step } from './basin.js';
import { surfacePolicy } from './surface.js';

test('preview is private; stale edit requires a new explicit comparison', () => {
  const original = { generation: 1, revision: 0, rules: 1 as const, state: initial() };
  const proposed = preview(original, { kind: 'dig', slot: 27 });
  expect(proposed.after.height[27]).toBe(7);
  expect(original.state.height[27]).toBe(8);
  const next = { ...original, revision: 1, state: step(original.state, proposed.action) };
  expect(current(next, proposed)).toBe(false);
  const changed = rebase(next, proposed);
  expect(changed.after.height[27]).toBe(6);
  expect(current(next, changed)).toBe(true);
  expect(original.state.height[27]).toBe(8);
  expect(() => rebase({ ...next, generation: 2 }, proposed)).toThrow('Cannot rebase');
  expect(() => rebase({ ...next, rules: 2 }, proposed)).toThrow('Cannot rebase');
  const fill = preview(next, { kind: 'fill', slot: 27 });
  expect(() => rebase({ ...original, revision: 2 }, fill)).toThrow('cannot fill');
});

test('only the two finite surface mappings enter the local selector', () => {
  const input = { version: 1, type: 'surface', rules: 2, component: 'a'.repeat(64), table: [2, 0, 1] };
  expect(surfacePolicy(input).modes).toEqual(['clay', 'natural', 'survey']);
  for (const invalid of [
    { type: 'flow' },
    { rules: 3 },
    { table: [2, 0, 0] },
    { table: [2, 0, 1, 2] },
    { source: 'not a policy' },
    { component: '' },
  ])
    expect(() => surfacePolicy({ ...input, ...invalid })).toThrow();
});
