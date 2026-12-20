import { describe, expect, test } from 'bun:test';
import { createInspectorModel } from './interaction';
function store() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
  };
}
const drag = (
  m: ReturnType<typeof createInspectorModel>,
  slot = 5,
  tool: 'dig' | 'fill' = 'dig',
  dx = 8,
  revision = 1,
) => {
  m.begin(slot, tool, 0, 0, revision);
  return m.end(slot, dx, 0, revision);
};
describe('local interaction proposals', () => {
  test('defaults, click, threshold and press-time action', () => {
    const m = createInspectorModel('a', store());
    expect(drag(m)).toBe('dig');
    expect(drag(m, 5, 'fill', 0)).toBe('fill');
    m.select(5, 'dig');
    m.patch('tile', 'fill', 6);
    expect(drag(m, 5, 'dig', 8)).toBe('fill');
    expect(drag(m, 5, 'dig', 2)).toBeUndefined();
    expect(drag(m, 5, 'dig', 0)).toBe('dig');
    expect(drag(m, 6, 'dig', 8)).toBe('dig');
  });
  test('crossing into or out of an override cancels, a shared binding still works', () => {
    const m = createInspectorModel('a', store());
    function cross(a: number, b: number) {
      m.begin(a, 'dig', 0, 0, 2);
      m.select(b, 'dig');
      return m.end(b, 10, 0, 2);
    }
    expect(cross(5, 4)).toBe('dig');
    m.select(4, 'dig');
    m.patch('tile', 'disabled', 3);
    expect(cross(5, 4)).toBeUndefined();
    m.select(4, 'dig');
    m.patch('tile', 'fill', 3);
    expect(cross(5, 4)).toBeUndefined();
    expect(cross(4, 5)).toBeUndefined();
    expect(cross(4, 4)).toBe('fill');
    expect(cross(5, 6)).toBe('dig');
  });
  test('disabled, inherit and scope precedence', () => {
    const m = createInspectorModel('a', store());
    m.select(5, 'dig');
    m.patch('world', 'fill', 3);
    m.patch('tile', 'disabled', 3);
    expect(drag(m, 5, 'dig', 0)).toBeUndefined();
    expect(drag(m, 5)).toBeUndefined();
    expect(drag(m, 6)).toBe('fill');
    m.select(5, 'dig');
    m.patch('tile', 'inherit', 3);
    expect(drag(m, 5)).toBe('fill');
    m.restore('tile');
    expect(drag(m, 5)).toBe('fill');
    m.reset();
    expect(drag(m, 5)).toBe('dig');
    m.undo();
    expect(drag(m, 5)).toBe('fill');
  });
  test('capture cancellation, stale revision, tool change and profile edits fail closed', () => {
    const m = createInspectorModel('a', store());
    m.begin(5, 'dig', 0, 0, 4);
    m.cancel();
    expect(m.end(5, 8, 0, 4)).toBeUndefined();
    m.begin(5, 'dig', 0, 0, 4);
    expect(m.end(5, 8, 0, 5)).toBeUndefined();
    m.begin(5, 'dig', 0, 0, 4);
    m.select(5, 'fill');
    expect(m.end(5, 8, 0, 4)).toBeUndefined();
    m.begin(5, 'dig', 0, 0, 4);
    m.patch('tile', 'fill', 3);
    expect(m.end(5, 8, 0, 4)).toBeUndefined();
    m.begin(5, 'dig', 0, 0, 4);
    expect(m.end(5, NaN, 0, 4)).toBeUndefined();
    expect(m.end(5, 8, 0, 4)).toBeUndefined();
  });
  test('same tab world isolation, persisted reload and concurrent profile edits', () => {
    const s = store(),
      a = createInspectorModel('a', s),
      b = createInspectorModel('b', s);
    a.select(5, 'dig');
    a.patch('tile', 'fill', 3);
    expect(drag(b)).toBe('dig');
    const a2 = createInspectorModel('a', s);
    expect(drag(a2)).toBe('fill');
    a.begin(5, 'dig', 0, 0, 1);
    a2.select(5, 'dig');
    a2.patch('tile', 'disabled', 3);
    a2.undo();
    expect(a.end(5, 8, 0, 1)).toBeUndefined();
    expect(drag(a)).toBe('fill');
  });
  test('denied storage never authorizes and temporary edits remain local', () => {
    const denied = {
      getItem() {
        throw Error('denied');
      },
      setItem() {
        throw Error('denied');
      },
    };
    const m = createInspectorModel('a', denied);
    m.select(5, 'dig');
    m.patch('tile', 'disabled', 3);
    expect(drag(m)).toBeUndefined();
    expect(drag(createInspectorModel('a', store()))).toBe('dig');
  });
});
