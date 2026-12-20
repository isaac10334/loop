// Standalone deterministic, integer simulation. Heights and water are 1/16 world unit.
import type { FieldPage } from './field-logic.js';
// The terminal revision is readable, but is never a valid base for a new edit.
export const MAX_EDITS = 4096;
export type State = { version: 1; height: number[]; water: number[]; spoil: number };
export type Action = { kind: 'dig' | 'fill'; slot: number } | { kind: 'flow' };

const SIZE = 8,
  COUNT = SIZE * SIZE,
  MAX_HEIGHT = 32;
const ground = Array.from({ length: COUNT }, (_, i) => {
  const row = Math.floor(i / SIZE),
    col = i % SIZE;
  if (col === 3) return row === 3 ? 8 : 24;
  return (row * 7 + col * 11 + 3) % 3;
});
const startingWater = ground.map((h, i) => (i % SIZE < 3 ? 8 - h : 0));
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
const EARTH = sum(ground),
  WATER = sum(startingWater);

function object(value: unknown, keys: string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const actual = Reflect.ownKeys(value);
  return (
    actual.length === keys.length &&
    keys.every((k) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, k);
      return actual.includes(k) && !!descriptor && 'value' in descriptor;
    })
  );
}
function int(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max &&
    !Object.is(value, -0)
  );
}
function vector(value: unknown, max: number): value is number[] {
  return (
    Array.isArray(value) &&
    value.length === COUNT &&
    Reflect.ownKeys(value).length === COUNT + 1 &&
    Array.from({ length: COUNT }, (_, i) => {
      const d = Object.getOwnPropertyDescriptor(value, String(i));
      return !!d && 'value' in d && int(d.value, 0, max);
    }).every(Boolean)
  );
}

/** Validate the entire versioned JSON schema, bounds and conserved inventories; return a detached copy. */
export function restore(value: unknown): State {
  if (
    !object(value, ['version', 'height', 'water', 'spoil']) ||
    value.version !== 1 ||
    !vector(value.height, MAX_HEIGHT) ||
    !vector(value.water, WATER) ||
    !int(value.spoil, 0, EARTH) ||
    sum(value.height) + value.spoil !== EARTH ||
    sum(value.water) !== WATER
  )
    throw new TypeError('invalid basin state');
  return { version: 1, height: [...value.height], water: [...value.water], spoil: value.spoil };
}
export function initial(): State {
  return { version: 1, height: [...ground], water: [...startingWater], spoil: 0 };
}
export function totals(state: State): { earth: number; water: number; spoil: number } {
  const s = restore(state);
  return { earth: sum(s.height) + s.spoil, water: sum(s.water), spoil: s.spoil };
}

/** Each source sends at most one unit to its lowest lower-head cardinal neighbor, based on the old state. */
export function step(state: State, action: Action): State {
  return stepUnder(state, action);
}

/** Only the owner supplies a fully validated flow permission table. */
export function stepUnder(state: State, action: Action, table?: readonly number[]): State {
  const s = restore(state);
  const kind =
    action && typeof action === 'object' ? Object.getOwnPropertyDescriptor(action, 'kind')?.value : undefined;
  if (
    !object(action, kind === 'flow' ? ['kind'] : ['kind', 'slot']) ||
    (kind !== 'flow' && kind !== 'dig' && kind !== 'fill')
  )
    throw new TypeError('invalid basin action');
  if (action.kind !== 'flow') {
    if (!int(action.slot, 0, COUNT - 1)) throw new TypeError('invalid slot');
    if (action.kind === 'dig') {
      if (s.height[action.slot] === 0) throw new RangeError('bedrock');
      s.height[action.slot]--;
      s.spoil++;
    } else {
      if (s.spoil === 0 || s.height[action.slot] === MAX_HEIGHT) throw new RangeError('cannot fill');
      s.height[action.slot]++;
      s.spoil--;
    }
    return s;
  }
  const delta = Array<number>(COUNT).fill(0);
  for (let i = 0; i < COUNT; i++) {
    if (!s.water[i]) continue;
    const row = Math.floor(i / SIZE),
      col = i % SIZE;
    const neighbors = [
      row > 0 ? i - SIZE : -1,
      col > 0 ? i - 1 : -1,
      col < SIZE - 1 ? i + 1 : -1,
      row < SIZE - 1 ? i + SIZE : -1,
    ];
    const head = s.height[i] + s.water[i];
    let target = -1,
      lowest = head;
    for (const n of neighbors) {
      if (n < 0) continue;
      const level = s.height[n] + s.water[n];
      if (level < lowest) {
        lowest = level;
        target = n;
      }
    }
    if (target !== -1 && (!table || table[Math.min(32, head - lowest)] === 1)) {
      delta[i]--;
      delta[target]++;
    }
  }
  s.water = s.water.map((v, i) => v + delta[i]);
  return s;
}

/** One fixed-size page per tile; moisture and color are visual hints, not water geometry. */
export function pages(state: State): FieldPage[] {
  const s = restore(state);
  return s.height.map((h, slot) => {
    const moisture = Math.min(1, s.water[slot] / 8);
    return {
      slot,
      cells: 8,
      origin: [(slot % SIZE) - 4, Math.floor(slot / SIZE) - 4],
      extent: 1,
      baseHeight: h / 16,
      amplitude: 0.025,
      moisture,
      rgb: [0.55 - 0.3 * moisture, 0.43 + 0.08 * moisture, 0.24 + 0.45 * moisture],
    };
  });
}
