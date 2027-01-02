import { compileInteractionProfile, type InteractionBinding } from '@loop-kit/ui';

export const limits = { thresholdPx: [0, 16], grabPx: [24, 72], step: [1, 30] } as const;
export type Settings = Readonly<Record<keyof typeof limits, number>>;
export const defaults: Settings = Object.freeze({ thresholdPx: 3, grabPx: 44, step: 1 });

function validate(value: Settings): Settings {
  if (!value || Object.keys(value).length !== Object.keys(limits).length ||
    (Object.keys(limits) as (keyof Settings)[]).some(key => {
      const [min, max] = limits[key];
      return !Number.isInteger(value[key]) || value[key] < min || value[key] > max;
    })) throw new Error('Invalid interaction settings.');
  return Object.freeze({ thresholdPx: value.thresholdPx, grabPx: value.grabPx, step: value.step });
}

/** The host supplies every rule and intent. Storage can only tune three numbers. */
export function resolveScrub(scope: string, settings: Settings) {
  const part = 'thumb';
  const trigger = 'drag';
  const bindings: InteractionBinding[] = [{
    id: 'default', part, trigger, scope: { kind: 'default' },
    behavior: { intent: 'adjust', ...defaults, bypassModifier: 'Shift' },
  }];
  if (settings !== defaults) bindings.push({
    id: 'personal', part, trigger, scope: { kind: 'object', id: scope },
    behavior: { intent: 'adjust', ...validate(settings), bypassModifier: 'Shift' },
  });
  const resolution = compileInteractionProfile({ revision: JSON.stringify(settings), bindings }).resolve({
    object: scope, pane: 'controls', editor: 'host', lane: 'value', position: 0, part, trigger,
  });
  if (resolution.status !== 'resolved') throw new Error('Cannot resolve interaction.');
  return resolution;
}

export function explain(scope: string, settings: Settings) {
  const { winner } = resolveScrub(scope, settings);
  return winner.scope.kind === 'object'
    ? 'The personal rule wins over the default because it targets this control only.'
    : 'The default wins because this control has no personal rule.';
}

type StoragePort = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Each control has a bounded, local undo history. Practice never calls save. */
export function openProfile(host: string, scope: string, storage?: StoragePort) {
  const key = `loop-${host}-interaction-v1:${scope}`;
  const unavailable = 'Browser storage unavailable. You can still practice.';
  const maxEntries = 10;
  let raw: string | null = null;
  let history: Settings[] = [];
  let error: string | null = null;
  try {
    storage ??= localStorage;
    raw = storage.getItem(key);
    if (raw !== null) {
      const entries = JSON.parse(raw);
      if (!Array.isArray(entries) || entries.length > maxEntries) throw new Error();
      history = entries.map(validate);
    }
  } catch {
    error = raw === null ? unavailable : 'Invalid saved interaction. Reset to use the defaults.';
  }

  function save(next: Settings[]) {
    if (!storage || error === unavailable) throw new Error(unavailable);
    const encoded = next.length ? JSON.stringify(next) : null;
    if (storage.getItem(key) !== raw) throw new Error('Interaction changed in another tab. Reload before saving.');
    try {
      if (encoded === null) storage.removeItem(key);
      else storage.setItem(key, encoded);
    } catch {
      throw new Error('Could not save interaction. Check browser storage.');
    }
    raw = encoded;
    history = next;
    error = null;
  }

  return {
    get current() { return history.at(-1) ?? defaults; },
    get explanation() { return explain(scope, this.current); },
    get canUndo() { return history.length > 0; },
    get error() { return error; },
    apply(settings: Settings) {
      if (error) throw new Error(error);
      save([...history, validate(settings)].slice(-maxEntries));
    },
    undo() { if (history.length) save(history.slice(0, -1)); },
    reset() { save([]); },
  };
}
