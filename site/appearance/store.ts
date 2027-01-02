import { hash } from '../workbench/registry.js';

export type Slot = 'theme' | 'gear';
export type Item = Readonly<{
  id: string;
  name: string;
  slot: Slot;
  variant: 'lagoon' | 'orchid' | 'resin' | 'solar' | 'lunar';
  digest: string;
  source?: string;
}>;

// Pins cover the exact UTF-8 recipe consumed by the trusted host. A fork
// gets its own local identity and label but keeps the original recipe.
export const catalog: readonly Item[] = Object.freeze(([
  { id: 'lagoon', name: 'Lagoon', slot: 'theme', variant: 'lagoon', digest: '630a3578fe4062cff6420f3dc3e657fe320f7bf08d6bc09ff25fa4898bda995b' },
  { id: 'orchid', name: 'Orchid', slot: 'theme', variant: 'orchid', digest: '9590f0d54e1d927579e9a2db35c31356564dbbdb79141baf061602d62d7b62cd' },
  { id: 'solar', name: 'Solar', slot: 'gear', variant: 'solar', digest: 'd03395a64b5a0112a9121606d176d6fd8b4e16405de0ed805b424b0c9c73ee0b' },
  { id: 'lunar', name: 'Lunar', slot: 'gear', variant: 'lunar', digest: '7855d0a8a3e0999349bb68beaf550753a9661341fa6cc054a952d1c34ef643cf' },
  { id: 'resin', name: 'Resin', slot: 'theme', variant: 'resin', digest: '26bba5b287cf0b702f8584987c4453fe16456f24bdcdb64faa2eec8da246bab0' },
] as const).map(item => Object.freeze(item)));

type Change = Readonly<{
  action: 'install' | 'revert' | 'fork';
  at: string;
  slot: Slot;
  from: string | null;
  to: string | null;
  digest: string | null;
  name?: string;
}>;

export interface AppearanceStore {
  readonly items: readonly Item[];
  readonly active: Readonly<Record<Slot, Item | null>>;
  readonly log: readonly Change[];
  readonly error: string | null;
  readonly canReset: boolean;
  canRevert(slot: Slot): boolean;
  fork(id: string, name: string): Promise<Item>;
  install(id: string): Promise<void>;
  revert(slot: Slot): Promise<void>;
  reset(): Promise<void>;
}

function check(ok: unknown, message = 'Invalid appearance history.'): asserts ok {
  if (!ok) throw new Error(message);
}

// Only the journal is persisted. Reconstruct every transition from verified
// recipes, including the exact predecessor for each independent undo stack.
// Browser storage is user-editable. These checks establish consistency only.
function replay(log: Change[], originals: readonly Item[]) {
  check(Array.isArray(log));
  const byId = new Map(originals.map(item => [item.id, item]));
  const names = new Set(originals.filter(item => item.id !== 'resin').map(item => item.name.toLowerCase()));
  names.add('original'); // The built-in fallback in both the picker and history.
  const active: Record<Slot, Item | null> = { theme: null, gear: null };
  const history: Record<Slot, (Item | null)[]> = { theme: [], gear: [] };
  for (const change of log) {
    const { action, at, slot, from, to, digest, name } = change;
    check(slot === 'theme' || slot === 'gear');
    check(new Date(at).toISOString() === at);
    check(Object.keys(change).length === (action === 'fork' ? 7 : 6));
    if (action === 'fork') {
      // Leave room for both UTF-8 labels and keys in a 64 KiB Loop UI frame.
      check(byId.size - originals.length < 64, 'This browser already holds 64 appearance forks.');
      const parent = from && byId.get(from);
      check(parent && parent.slot === slot && parent.digest === digest);
      check(typeof to === 'string' && /^fork-[a-f0-9]{32}$/.test(to) && !byId.has(to));
      check(typeof name === 'string' && name === name.trim() && name.length > 0 &&
        name.length <= 48 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(name), 'Choose a name of 1–48 visible characters.');
      check(!names.has(name.toLowerCase()), 'Choose a different name for this fork.');
      names.add(name.toLowerCase());
      byId.set(to, Object.freeze({ ...parent, id: to, source: parent.id, name }));
    } else {
      const current = active[slot];
      check(from === (current?.id ?? null));
      const next = to === null ? null : byId.get(to);
      check(next === null || (next && next.slot === slot));
      check(digest === (next?.digest ?? null));
      if (action === 'install') {
        check(next && next !== current, 'This item is already installed.');
        history[slot].push(current);
      } else {
        check(action === 'revert' && history[slot].pop() === next, 'There is no earlier choice for this slot.');
      }
      active[slot] = next;
    }
    Object.freeze(change);
  }
  return { items: Object.freeze([...byId.values()]), active: Object.freeze(active), history, log: Object.freeze(log) };
}

type StoragePort = Pick<Storage, 'getItem' | 'setItem'>;

/** Pass a host-specific key. No preview writes. A failed write leaves the
 * previous selection and journal intact. Only corrupt history can be reset. */
export async function openStore(storage: StoragePort | null, key: string, signal?: AbortSignal): Promise<AppearanceStore> {
  let raw: string | null = null;
  let error: string | null = null;
  let canReset = false;
  let state = replay([], []);
  try {
    await Promise.all(catalog.map(async ({ slot, variant, digest }) => {
      const bytes = new TextEncoder().encode(JSON.stringify({ slot, variant }));
      check(await hash(bytes.buffer) === digest);
    }));
    state = replay([], catalog);
  } catch {
    error = 'Could not verify the appearance catalog. Reload on a secure connection.';
  }
  if (!error) {
    try {
      if (!storage) throw new Error();
      raw = storage.getItem(key);
    } catch {
      error = 'Browser storage unavailable. Preview only. Enable storage and reload to save changes.';
    }
    if (raw !== null) {
      try {
        state = replay(JSON.parse(raw), catalog);
      } catch {
        canReset = true;
        error = 'Saved appearance history is invalid. Reset it to restore defaults and save new changes.';
      }
    }
  }

  async function save(change: Change | null) {
    if (change) check(!error, error ?? undefined);
    else check(canReset, 'Only invalid history can be reset.');
    const expected = raw;
    const next = replay(change ? [...state.log, change] : [], catalog);
    const encoded = JSON.stringify(next.log);
    function commit() {
      signal?.throwIfAborted();
      check(storage && storage.getItem(key) === expected, 'Appearance history changed. Reload before saving.');
      try {
        storage.setItem(key, encoded);
      } catch {
        throw new Error('Could not save appearance. Check browser storage and try again.');
      }
      raw = encoded;
      state = next;
      error = null;
      canReset = false;
    }
    const locks = globalThis.navigator?.locks;
    if (locks) await locks.request(key, { signal }, commit);
    else commit();
  }

  function find(id: string) {
    const item = state.items.find(item => item.id === id);
    check(item, 'Unknown appearance item.');
    return item;
  }

  return {
    get items() { return state.items; },
    get active() { return state.active; },
    get log() { return state.log; },
    get error() { return error; },
    get canReset() { return canReset; },
    canRevert(slot) { return state.history[slot].length > 0; },
    async fork(id, name) {
      const { slot, digest } = find(id);
      // Older journals may already have a fork named Resin. Reserve it only for new writes.
      check(name.trim().toLowerCase() !== 'resin', 'Choose a different name for this fork.');
      const to = 'fork-' + crypto.randomUUID().replaceAll('-', '');
      await save({ action: 'fork', at: new Date().toISOString(), slot, from: id, to, digest, name: name.trim() });
      return find(to);
    },
    async install(id) {
      const { slot, digest } = find(id);
      await save({ action: 'install', at: new Date().toISOString(), slot, from: state.active[slot]?.id ?? null, to: id, digest });
    },
    async revert(slot) {
      const previous = state.history[slot].at(-1);
      await save({ action: 'revert', at: new Date().toISOString(), slot, from: state.active[slot]?.id ?? null,
        to: previous?.id ?? null, digest: previous?.digest ?? null });
    },
    reset() { return save(null); },
  };
}
