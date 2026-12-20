import { describe, expect, test } from 'bun:test';
import { initial, pages, restore, step, totals, type Action } from './basin';

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

describe('basin', () => {
  test('gate blocks flow until dug, then feeds the dry basin', () => {
    const start = initial(),
      snapshot = clone(start);
    let s = start;
    for (let i = 0; i < 30; i++) s = step(s, { kind: 'flow' });
    expect(s.water).toEqual(start.water);
    s = step(s, { kind: 'dig', slot: 27 });
    expect(s.spoil).toBe(1);
    for (let i = 0; i < 40; i++) s = step(s, { kind: 'flow' });
    expect(s.water.some((v, i) => i % 8 >= 4 && v > 0)).toBe(true);
    expect(totals(s)).toEqual({ ...totals(start), spoil: 1 });
    s = step(s, { kind: 'fill', slot: 27 });
    expect(s.spoil).toBe(0);
    expect(start).toEqual(snapshot);
  });
  test('pages span exactly eight by eight tiles and reflect edits', () => {
    const s = initial(),
      p = pages(s),
      changed = pages(step(s, { kind: 'dig', slot: 27 }));
    expect(p).toHaveLength(64);
    expect(p[0].origin).toEqual([-4, -4]);
    expect(p[63].origin).toEqual([3, 3]);
    expect(p.every((x, i) => x.slot === i && x.extent === 1 && x.cells === 8)).toBe(true);
    expect(changed[27].baseHeight).toBe(p[27].baseHeight - 1 / 16);
    expect(p[0].moisture).toBeGreaterThan(p[7].moisture);
  });
  test('1000 seeded actions conserve inventories and cold replay matches', () => {
    const baseline = totals(initial());
    let s = initial(),
      seed = 0xdecafbad;
    const history: Action[] = [];
    let checkpoint = clone(s);
    for (let i = 0; i < 1000; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const slot = (seed >>> 8) % 64;
      let a: Action =
        seed % 3 === 0 ? { kind: 'flow' } : seed % 3 === 1 ? { kind: 'dig', slot } : { kind: 'fill', slot };
      if (
        (a.kind === 'dig' && s.height[slot] === 0) ||
        (a.kind === 'fill' && (!s.spoil || s.height[slot] === 32))
      )
        a = { kind: 'flow' };
      history.push(a);
      s = step(s, a);
      expect(totals(s).earth).toBe(baseline.earth);
      expect(totals(s).water).toBe(baseline.water);
      if (i === 499) checkpoint = clone(s);
    }
    expect(history.reduce(step, initial())).toEqual(s);
    expect(history.slice(500).reduce(step, restore(checkpoint))).toEqual(s);
    expect(restore(clone(s))).toEqual(s);
  });
  test('reject malformed, stale, out-of-bounds, or inconsistent state', () => {
    const s = initial();
    for (const invalid of [
      null,
      {},
      { ...s, version: 2 },
      { ...s, stale: 1 },
      { ...s, height: s.height.slice(1) },
      { ...s, height: s.height.map((v, i) => (i ? v : -1)) },
      { ...s, water: s.water.map((v, i) => (i ? v : v + 1)) },
      { ...s, spoil: 1 },
      { ...s, spoil: NaN },
      { ...s, spoil: -0 },
    ])
      expect(() => restore(invalid)).toThrow();
    const copied = restore(s);
    copied.height[0]++;
    expect(copied.height[0]).not.toBe(s.height[0]);
  });
  test('reject invalid actions without changing state', () => {
    const s = initial(),
      before = clone(s);
    for (const action of [
      null,
      {},
      { kind: 'flow', slot: 1 },
      { kind: 'dig', slot: 64 },
      { kind: 'fill', slot: 1 },
      { kind: 'dig', slot: 0.5 },
      { kind: 'x', slot: 1 },
      { kind: 'dig', slot: -1 },
      { kind: 'dig', slot: NaN },
      { kind: 'dig', slot: 1, stale: true },
    ])
      expect(() => step(s, action as Action)).toThrow();
    const bedrock = s.height.findIndex((h) => h === 0);
    expect(() => step(s, { kind: 'dig', slot: bedrock })).toThrow();
    expect(s).toEqual(before);
  });
});
