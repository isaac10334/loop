import { expect, test } from 'bun:test';
import { beginInteraction } from '@loop-kit/ui';
import { defaults, explain, openProfile, resolveScrub } from './profile.js';

function memory() {
  const data = new Map<string, string>();
  return {
    data,
    getItem(key: string) { return data.get(key) ?? null; },
    setItem(key: string, value: string) { data.set(key, value); },
    removeItem(key: string) { data.delete(key); },
  };
}

const custom = { thresholdPx: 8, grabPx: 60, step: 10 };

test('a practice rule resolves and snaps relative to the press without writing', () => {
  const storage = memory();
  const saved = openProfile('site', 'angle', storage);
  expect(saved.explanation).toContain('default wins');
  const rule = resolveScrub('angle', custom);
  expect(explain('angle', custom)).toContain('personal rule wins');
  expect(rule.winner.scope).toEqual({ kind: 'object', id: 'angle' });
  expect(rule.winner.behavior.grabPx).toBe(60);
  expect(rule.contenders.map(c => c.reason)).toEqual(['winner', 'overridden']);
  const press = { x: 0, y: 0, pointerId: 1, logical: 1, head: 1, generation: 0, value: 2 };
  const gesture = beginInteraction(rule, press);
  expect(gesture.sample({ ...press, phase: 'move', x: 7, logical: 8 }).phase).toBe('pending');
  expect(gesture.sample({ ...press, phase: 'move', x: 8, logical: 9 }).value).toBe(12);
  expect(gesture.sample({ ...press, phase: 'move', x: 8, logical: 9, modifiers: ['Shift'] }).value).toBe(10);
  expect(gesture.cancel('escape').phase).toBe('cancelled');
  expect(gesture.sample({ ...press, phase: 'release' }).phase).toBe('ignored');
  expect(saved.current).toEqual(defaults);
  expect(storage.data.size).toBe(0);
});

test('undo survives reload and reset only clears the affected host and control', () => {
  const storage = memory();
  const load = (host = 'site', scope = 'angle') => openProfile(host, scope, storage);
  const profile = load();
  profile.apply(custom);
  profile.apply({ ...custom, step: 5 });
  expect(load().current.step).toBe(5);
  expect(load('desk').current).toEqual(defaults);
  expect(load('site', 'zoom').current).toEqual(defaults);
  load('desk').apply(custom);
  load().undo();
  expect(load().current).toEqual(custom);
  expect(load().explanation).toContain('personal rule wins');
  load().reset();
  expect(load().current).toEqual(defaults);
  expect(load().canUndo).toBe(false);
  expect(load('desk').current).toEqual(custom);
});

test('corrupt or stale settings cannot silently replace local state', () => {
  const storage = memory();
  const load = () => openProfile('desk', 'angle', storage);
  const old = load();
  load().apply(custom);
  expect(() => old.apply(defaults)).toThrow('another tab');
  const [key] = storage.data.keys();
  for (const invalid of [{ step: 1.1 }, { thresholdPx: -1 }, { grabPx: 73 }, { intent: 'edit' }]) {
    storage.setItem(key!, JSON.stringify([{ ...custom, ...invalid }]));
    const profile = load();
    expect(profile.error).toContain('Invalid');
    expect(profile.current).toEqual(defaults);
    expect(() => profile.apply(custom)).toThrow('Invalid');
    profile.reset();
    expect(profile.error).toBeNull();
    expect(() => profile.apply({ ...custom, ...invalid })).toThrow('Invalid');
  }
  storage.setItem = () => { throw new Error('Quota'); };
  const denied = load();
  expect(() => denied.apply(custom)).toThrow('Could not save');
  expect(denied.current).toEqual(defaults);
  expect(denied.canUndo).toBe(false);
});
