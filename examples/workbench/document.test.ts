import { test, expect } from 'bun:test';
import { createDocument, type Apply } from './document.js';

type Fields = { x: number; y: number };
type Edit = { key: keyof Fields; from: number; to: number };
const apply: Apply<Fields, Edit> = (state, { key, from, to }) => {
  if (state[key] !== from) throw Error('conflict');
  return { state: { ...state, [key]: to }, inverse: { key, from: to, to: from } };
};
const start = { x: 0, y: 0 };
const move: Edit = {key:'x', from:0, to:1};

test('serialize writers, compensate one edit and preserve unrelated history', async () => {
  const doc = createDocument(start, apply);
  const events: number[] = [];
  const off = doc.subscribe(f => events.push(f.head));
  const a = doc.submit('A', move, 0);
  const b = doc.submit('B', {...move, key:'y'}, 0);
  expect((await a).head).toBe(1);
  await expect(b).rejects.toThrow('STALE');
  await doc.submit('B', {...move, key:'y'}, 1);
  expect((await doc.undo('A', 2)).undoOf).toBe(1);
  expect(doc.state).toEqual({x:0,y:1});
  off();
  await doc.undo('B', 3);
  expect(events).toEqual([1,2,3]);
  await expect(doc.undo('B',4)).rejects.toThrow('NOTHING');
});

test('conflicting compensation retains inverse and does not overwrite a colleague', async () => {
  const doc = createDocument(start, apply);
  await doc.submit('A', move, 0);
  await doc.submit('B', {key:'x', from:1,to:2}, 1);
  await expect(doc.undo('A', 2)).rejects.toThrow('conflict');
  expect(doc.state.x).toBe(2);
  await doc.undo('B', 2);
  await doc.undo('A', 3);
  expect(doc.state.x).toBe(0);
});

test('denial during journal wait, persistence failure and disposal emit no acceptance', async () => {
  let authorized = true;
  const doc = createDocument(start, apply, {
    authorize: () => authorized,
    journal: { close() {}, async append(_, change, guard) {
      if (change.fact.actor === 'B') throw Error('disk full');
      authorized = false;
      guard();
    } },
  });
  const events: number[] = [];
  doc.subscribe(f => events.push(f.head));
  await expect(doc.submit('A', move, 0)).rejects.toThrow('DENIED');
  authorized = true;
  await expect(doc.submit('B', move, 0)).rejects.toThrow('disk full');
  const late = doc.submit('A', move, 0);
  doc.dispose();
  await expect(late).rejects.toThrow('DISPOSED');
  expect(doc.head).toBe(0);
  expect(events).toEqual([]);
});
