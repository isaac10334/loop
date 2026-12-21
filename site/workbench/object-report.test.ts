import { expect, test } from 'bun:test';
import { openReport, reportLimit } from './object-report.js';

const from = 'sha256:' + '1'.repeat(64);
const to = 'sha256:' + '2'.repeat(64);
const comparison = {
  status: 'comparison', from, to, global: [], changes: { render: ['source', 'parent'] },
  affected: ['page', 'panel', 'render'], before_via: { page: 'panel', panel: 'render' }, after_via: { page: 'render', panel: 'render' },
};
const git = { observed: 'a'.repeat(40), status: 'accepted', reason: 'target_head' };
const store = { observed: to, status: 'accepted', reason: 'receipt_and_head' };
const delivery = { plan: from, confirmed: true, git, stores: { fork: store } };
const read = (value: unknown) => openReport(new Blob([JSON.stringify(value)]));

test('comparison keeps each route separate and accepts global and empty results', async () => {
  const report = await read(comparison);
  if (report.kind !== 'comparison') throw new Error('expected comparison');
  expect(report.before.get('page')).toBe('panel');
  expect(report.after.get('page')).toBe('render');
  const same = { ...comparison, to: from, affected: [], changes: {}, before_via: {}, after_via: {} };
  expect((await read(same)).kind).toBe('comparison');
  expect((await read({ ...same, to, global: ['policy'], affected: ['constructor', '__proto__'] })).kind).toBe('comparison');
});

test('unsupported, cyclic, dangling and contradictory comparisons do not render', async () => {
  for (const bad of [
    { to: from }, { from: 'current' }, { global: ['publish'] }, { affected: ['render'] },
    { affected: [...comparison.affected, 'page'] }, { source: '<img onerror=alert(1)>' },
    { changes: { render: ['source', 'removed'] } }, { changes: { render: ['added'] } },
    { after_via: { page: 'panel', panel: 'page' } }, { before_via: { page: 'panel' } },
    { after_via: { panel: 'missing' } }, { changes: {} },
  ]) await expect(read({ ...comparison, ...bad })).rejects.toThrow();
});

test('delivery status, reason, authority type and observed pin must agree', async () => {
  expect((await read(delivery)).kind).toBe('delivery');
  for (const row of [
    { status: 'unknown', reason: 'wrong_authority' },
    { status: 'rejected', reason: 'head_advanced', observed: from },
    { status: 'pending', reason: 'no_decision', observed: from },
  ]) {
    const plan = { ...delivery, stores: { second: row } };
    await expect(read(plan)).rejects.toThrow();
    expect((await read({ ...plan, confirmed: false })).kind).toBe('delivery');
  }
  for (const bad of [
    { confirmed: false }, { git: store }, { git: { ...git, observed: '0'.repeat(40) } },
    { stores: {} }, { stores: { fork: git } }, { stores: { fork: { ...store, status: 'unknown' } } },
    { stores: { fork: { ...store, reason: 'toString' } } }, { stores: { fork: { ...store, observed: undefined } } },
  ]) await expect(read({ ...delivery, ...bad })).rejects.toThrow();
});

test('reject duplicate and escaped keys, invalid UTF-8 and oversized files before display', async () => {
  const json = JSON.stringify(delivery);
  for (const raw of [
    json.replace('{', '{"confirmed":false,'), json.replace('"fork":{', '"fork":{"status":"unknown",'),
    json.replace('"plan"', '"\\u0070lan"'), new Uint8Array([0xff]), ' '.repeat(reportLimit) + json,
  ]) await expect(openReport(new Blob([raw]))).rejects.toThrow();
});
