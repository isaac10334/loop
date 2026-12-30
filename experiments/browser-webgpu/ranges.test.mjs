import { expect, test } from 'bun:test';
import { dirtyRanges } from './ranges.mjs';
import { simulation } from './replay.mjs';

test('only contiguous edits to the obstacle and sparse particles are transferred', () => {
  const { data } = simulation();
  const previous = data.slice();
  expect(dirtyRanges(previous, data)).toEqual([]);
  data.set([1100, 720], 2);
  expect(dirtyRanges(previous, data)).toEqual([[8, 8]]);
  data.set([20, 40], 8);
  data[data.length - 1] += 1;
  const ranges = dirtyRanges(previous, data);
  expect(ranges).toEqual([[8, 8], [32, 8], [data.byteLength - 4, 4]]);
  for (const [offset, bytes] of ranges) {
    previous.set(data.subarray(offset / 4, (offset + bytes) / 4), offset / 4);
  }
  expect(previous).toEqual(data);
});

test('view-relative comparisons preserve signed zero and NaN payloads', () => {
  const a = new Uint32Array([1, 0, 0x7fc00001, 0x7fc00002]);
  const b = new Uint32Array([0x80000000, 0x7fc00001, 0x7fc00003, 2]);
  const previous = new Float32Array(a.buffer, 4, 3);
  const next = new Float32Array(b.buffer, 0, 3);
  expect(dirtyRanges(previous, next)).toEqual([[0, 4], [8, 4]]);
  expect(() => dirtyRanges(previous, next.subarray(1))).toThrow(RangeError);
});

test('more than 64 writes collapse to one full upload, including a moving tick', () => {
  const frame = simulation();
  const previous = frame.data.slice();
  for (let i = 0; i < 64; i++) frame.data[i * 2] += 1;
  expect(dirtyRanges(previous, frame.data)).toHaveLength(64);
  frame.data[128] += 1;
  expect(dirtyRanges(previous, frame.data)).toEqual([[0, previous.byteLength]]);
  frame.data.set(previous);
  frame.step(0);
  expect(dirtyRanges(previous, frame.data)).toEqual([[0, previous.byteLength]]);
});
