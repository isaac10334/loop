import { expect, test } from 'bun:test';
import { makeHandoff, matches, parseHandoff, type Policy } from './handoff.js';
import { sha256 } from './timeline.js';
import type { Build } from '../../../tooling/cloud-compiler/contract.js';
const pin = 'a'.repeat(64),
  digest = 'b'.repeat(64);
async function example(source = ';; Δ\n(component)') {
  const job = {
    status: 'succeeded',
    id: '9'.repeat(32),
    source_sha256: await sha256(source),
    digest,
    pins: { driver: pin, parser: pin, wasmtime: pin },
    project: 'not-included',
    events: [{ worker: 'private' }],
  } as unknown as Build;
  const table: Policy = { version: 1, type: 'surface', rules: 1, component: digest, table: [1, 2, 0] };
  return { job, record: makeHandoff(job, source, table) };
}
test('a portable copy identifies its source and exact build without carrying runtime authority', async () => {
  const { job, record } = await example();
  const text = JSON.stringify(record);
  expect(text).not.toContain('private');
  expect(text).not.toContain('not-included');
  const saved = await parseHandoff(text);
  expect(saved).toEqual(record);
  expect(matches(saved, job)).toBe(true);
  for (const changes of [
    { status: 'cancelled' },
    { digest: pin },
    { id: '8'.repeat(32) },
    { source_sha256: pin },
    { pins: { ...job.pins, driver: digest } },
  ])
    expect(matches(saved, { ...job, ...changes } as Build)).toBe(false);
});
test('altered text, operation, pins, component or expanded policy is rejected', async () => {
  const { record: h } = await example();
  for (const bad of [
    null,
    { ...h, source: h.source + ' ' },
    { ...h, sourceHash: digest },
    { ...h, compiler: { ...h.compiler, driver: 'v1' } },
    { ...h, compiler: { ...h.compiler, auth: 42 } },
    { ...h, operation: 'private' },
    { ...h, version: 2 },
    { ...h, grants: [] },
    { ...h, table: { ...h.table, table: [1, 2, 1] } },
    { ...h, table: { ...h.table, component: pin } },
    { ...h, table: { ...h.table, table: [1, 2, 0, 1] } },
  ]) {
    await expect(parseHandoff(JSON.stringify(bad))).rejects.toThrow();
  }
});
test('LF and Unicode byte budget survive JSON expansion; no lossy textarea import', async () => {
  const text = '\x01'.repeat(65536),
    ok = await example(text);
  expect((await parseHandoff(JSON.stringify(ok.record))).source).toBe(text);
  for (const source of ['\0', '\r\n', '\ud800', 'é'.repeat(32769)]) {
    const { record } = await example(source);
    await expect(parseHandoff(JSON.stringify(record))).rejects.toThrow();
  }
});
