import { expect, test } from 'bun:test';
import { inspect, type Contribution } from './inspector';
import { bindPlan, resolvePanels } from './plan';

test('a verified plan binds the exact child collection and artifact before opening', () => {
  const pin = 'b'.repeat(64);
  const entry = {...panel(pin), children:['left','right']};
  const plan = resolvePanels([entry], 'browser', {inspector:pin, kit:pin, config:pin});
  expect(bindPlan(plan, [entry], 'browser')[0]).toBe(entry);
  expect(() => bindPlan(plan, [{...entry, children:['right','left']}], 'browser')).toThrow('E_PANEL_PLAN');
  expect(() => bindPlan(plan, [{...entry, sha256:'c'.repeat(64)}], 'browser')).toThrow('E_PANEL_PLAN');
  expect(() => bindPlan(plan, [entry], 'headless')).toThrow('E_PANEL_PLAN');
});

function panel(sha256: string): Contribution {
  return {name: 'review', sha256, open: async () => async () => sha256};
}

test('replacing an installed pin does not retarget a handle or rollback', async () => {
  const app = await inspect([], [panel('one')]);
  try {
    await app.select('review');
    const old = app.handle();
    app.install([panel('two')]);
    expect(await old()).toBe('one');
    expect(await app.select('review')).toBe('two');
    expect(await app.rollback()).toBe('one');
    await expect(old()).rejects.toThrow('E_PANEL_REPLACED');
    expect(app.snapshot().sha256).toBe('one');
  } finally { await app.dispose(); }
});

test('cancel an in-flight candidate and preserve the active generation', async () => {
  let closed = 0;
  const app = await inspect([], [{ ...panel('slow'), async open(scope) {
    scope.defer(() => { closed++; });
    return async () => { throw Error('must not be called'); };
  }}]);
  try {
    const pending = app.select('review');
    const cancelled = app.cancel();
    await expect(pending).rejects.toThrow('E_PANEL_CANCELLED');
    await cancelled;
    expect(closed).toBe(1);
    expect(app.snapshot().generation).toBe(1);
    expect(await app.handle()()).toBe('0 unavailable / 0 tasks');
  } finally { await app.dispose(); }
});
