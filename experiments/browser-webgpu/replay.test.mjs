import { expect, test } from 'bun:test';
import { edit, samples, simulation, stats, warmup } from './replay.mjs';

test('fixed inputs move the camera, move one occluder once and reuse bounded storage', () => {
  const a = simulation(), b = simulation();
  const storage = a.data;
  expect(storage.byteLength).toBe(131088);
  for (let tick = 0; tick < warmup + samples; tick++) {
    a.step(tick);
    b.step(tick);
    expect(a.data).toBe(storage);
    expect([...storage.subarray(2, 4)]).toEqual(tick < edit ? [860, 490] : [1100, 720]);
    if (tick === edit - 1) expect([...storage.subarray(0, 2)]).toEqual([240, 0]);
  }
  expect(a.data).toEqual(b.data);
});

test('nearest rank includes zero durations and retains the worst outlier', () => {
  const values = Array.from({ length: 100 }, (_, i) => 99 - i);
  expect(stats(values)).toEqual({ p50: 49, p95: 94, p99: 98, max: 99 });
});
