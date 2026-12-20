import type { BuildEvent } from './timeline.js';

// Loop CLI frames.jsonl: durations are independent measurements, not additive causes.
export const PROFILE_BUDGET_US = 1_000_000 / 120;
export const PROFILE_MAX_FRAMES = 12_500;
const stages = [
  ['Acquire', 'timing', 'acquireUs', 0.001],
  ['Encode / submit', 'timing', 'encodeSubmitUs', 0.001],
  ['PNG copy', 'timing', 'copyPngUs', 0.001],
  ['Present call', 'timing', 'presentCallUs', 0.001],
  ['Simulation step', 'work', 'stepNs', 0.000001],
  ['Validation', 'work', 'validateNs', 0.000001],
  ['Pack / upload', 'work', 'packUploadNs', 0.000001],
  ['GPU scene', 'work', 'gpuSceneMs', 1],
] as const;
type Stage = { name: string; ms: number | null };
export type ProfileFrame = { frameId: number; inputAtUs: number; inputToPresentUs: number; stages: Stage[] };
export type Profile = { events: BuildEvent[]; firstLate?: ProfileFrame; frames: number };
function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(`Invalid ${label}`);
  return value as Record<string, unknown>;
}
function number(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw Error(`Invalid ${label}`);
  return value;
}
/** Accept only frame data, never code or a capture path. The eight-second view is not rescaled. */
export function parseProfile(text: string): Profile {
  if (text.length > 20_000_000) throw Error('Input exceeds 20 MB');
  const trimmed = text.trim();
  if (!trimmed) throw Error('Empty profile');
  const rows: unknown = trimmed.startsWith('[')
    ? JSON.parse(trimmed)
    : trimmed.split(/\r?\n/).map((line) => JSON.parse(line));
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > PROFILE_MAX_FRAMES)
    throw Error('Expected 1–12500 profile frames');
  const ids = new Set<number>();
  const events: BuildEvent[] = [];
  let firstLate: ProfileFrame | undefined,
    start = 0,
    previous = -1;
  rows.forEach((value, index) => {
    const row = record(value, `frame ${index}`),
      timing = record(row.timing, 'timing'),
      work = record(row.work, 'work');
    const frameId = number(row.frameId, 'frameId'),
      inputAtUs = number(row.inputAtUs, 'inputAtUs');
    const inputToPresentUs = number(row.inputToPresentUs, 'inputToPresentUs');
    if (!Number.isSafeInteger(frameId) || ids.has(frameId))
      throw Error('Frame IDs must be unique safe integers');
    if (!Number.isSafeInteger(inputAtUs) || !Number.isSafeInteger(inputToPresentUs))
      throw Error('Frame microseconds must be safe integers');
    if (inputAtUs < previous) throw Error('Frames must be ordered by inputAtUs');
    ids.add(frameId);
    previous = inputAtUs;
    if (!index) start = inputAtUs;
    const elapsedMs = (inputAtUs - start) / 1000;
    if (elapsedMs >= 8000) throw Error('Profile exceeds the eight-second view');
    const measured = stages.map(([name, group, key, factor], stage) => {
      const value = (group === 'timing' ? timing : work)[key];
      if (value === undefined || value === null) return { name, ms: null };
      const ms = number(value, key) * factor;
      if (ms > 1_000_000) throw Error(`Invalid ${key}`);
      events.push({ id: `frame-${frameId}-stage-${stage + 1}`, stage, elapsedMs, durationMs: ms });
      return { name, ms };
    });
    if (!firstLate && inputToPresentUs > PROFILE_BUDGET_US)
      firstLate = { frameId, inputAtUs, inputToPresentUs, stages: measured };
  });
  if (!events.length) throw Error('No supported stage measurements');
  return { events, firstLate, frames: rows.length };
}

/** Invalidating a pending operation prevents both stale commits and stale errors. */
export function importGate() {
  let generation = 0,
    closed = false;
  return {
    invalidate() {
      generation++;
    },
    close() {
      closed = true;
      generation++;
    },
    async run<T>(read: () => Promise<T>, commit: (data: T) => void, fail: (error: unknown) => void) {
      const ticket = ++generation;
      try {
        const data = await read();
        if (!closed && ticket === generation) commit(data);
      } catch (error) {
        if (!closed && ticket === generation) fail(error);
      }
    },
  };
}
