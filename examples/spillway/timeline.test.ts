import { describe, expect, test } from 'bun:test';
import { changed, descriptor } from './field-logic.js';
import { generated, mountTimeline, naive, parseEvents, Timeline } from './timeline.js';
import { importGate, parseProfile } from './profile.js';

describe('timeline', () => {
  test('100k bounded correction matches full recomputation and undo', () => {
    const m = new Timeline(generated());
    const before = m.pages();
    const resident = new Map(before.map((p) => [p.slot, descriptor(p)]));
    const chosen = m.stats(0).slowest!;
    const original = chosen.durationMs;
    const slot = m.correct(chosen.id, 500_000);
    expect(slot).toBe(0);
    const full = naive(m.events.values());
    for (let i = 0; i < 64; i++) {
      expect(m.stats(i).count).toBe(full[i].count);
      expect(m.stats(i).sum).toBe(full[i].sum);
    }
    expect(m.stats(0).slowest?.id).toBe(chosen.id);
    expect(m.stats(0).slowest?.durationMs).toBe(500_000);
    expect(changed(m.pages(), resident).records.length).toBe(1);
    expect(m.undo()).toBe(0);
    expect(m.events.get(chosen.id)?.durationMs).toBe(original);
    expect(changed(m.pages(), resident).records.length).toBe(0);
  });
  test('bounded versus naive CPU work evidence', () => {
    const m = new Timeline(generated());
    const id = m.stats(0).slowest!.id;
    let start = performance.now();
    for (let i = 0; i < 200; i++) {
      const slot = m.correct(id, 2000 + i);
      m.page(slot);
    }
    const boundedMs = performance.now() - start;
    start = performance.now();
    for (let i = 0; i < 200; i++) naive(m.events.values());
    const naiveMs = performance.now() - start;
    console.log(
      `200 point corrections+page: ${boundedMs.toFixed(2)} ms; 200 naive 100k scans: ${naiveMs.toFixed(2)} ms (CPU only)`,
    );
    expect(m.stats(0).sum).toBe(naive(m.events.values())[0].sum);
  });
  test('negative control: unchanged point changes no descriptor', () => {
    const m = new Timeline(generated());
    const pages = m.pages(),
      resident = new Map(pages.map((p) => [p.slot, descriptor(p)]));
    const e = m.stats(31).slowest!;
    expect(m.correct(e.id, e.durationMs)).toBe(31);
    expect(changed(m.pages(), resident).records.length).toBe(0);
  });
  test('heap reorders after reductions and rejects bad input without mutation', () => {
    const m = new Timeline([
      { id: 'a', stage: 0, elapsedMs: 0, durationMs: 10 },
      { id: 'b', stage: 0, elapsedMs: 0, durationMs: 9 },
    ]);
    m.correct('a', 1);
    expect(m.stats(0).slowest?.id).toBe('b');
    expect(() => m.correct('b', Infinity)).toThrow();
    expect(m.stats(0).sum).toBe(10);
    m.undo();
    expect(m.stats(0).slowest?.id).toBe('a');
  });
  test('JSON enforces finite fields, unique IDs, range and count', () => {
    for (const s of [
      '[]',
      '[{"id":"a","stage":0,"elapsedMs":0,"durationMs":1e999}]',
      '[{"id":"a","stage":8,"elapsedMs":0,"durationMs":1}]',
      '[{"id":"a","stage":0,"elapsedMs":8000,"durationMs":1}]',
      '[{"id":"a","stage":0,"elapsedMs":0,"durationMs":1},{"id":"a","stage":0,"elapsedMs":0,"durationMs":1}]',
    ])
      expect(() => parseEvents(s)).toThrow();
    expect(parseEvents('[{"id":"ok","stage":0,"elapsedMs":2,"durationMs":3}]').length).toBe(1);
    expect(() => parseEvents(JSON.stringify(Array(100001).fill({})))).toThrow();
  });
});
