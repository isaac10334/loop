import {
  beginInteraction,
  compileInteractionProfile,
  patchInteractionProfile,
  type InteractionBinding,
  type InteractionGesture,
  type InteractionProfile,
  type InteractionTarget,
} from '@loop-kit/ui';

export type Tool = 'dig' | 'fill';
type Action = Tool | 'disabled' | 'inherit';
type Scope = 'tile' | 'world';
type Patch = { scope: Scope; slot: number; action: Action; threshold: number };
type Store = Pick<Storage, 'getItem' | 'setItem'>;
const validSlot = (n: number) => Number.isInteger(n) && n >= 0 && n < 64;
const target = (slot: number): InteractionTarget => ({
  object: `tile:${slot}`,
  pane: 'field',
  editor: 'spillway',
  lane: 'tiles',
  position: slot,
  part: 'tile',
  trigger: 'drag',
});
const rule = (p: Patch): InteractionBinding => ({
  id: p.scope === 'world' ? 'world' : `tile:${p.slot}`,
  scope: p.scope === 'world' ? { kind: 'editor', id: 'spillway' } : { kind: 'object', id: `tile:${p.slot}` },
  part: 'tile',
  trigger: 'drag',
  behavior:
    p.action === 'inherit' || p.action === 'disabled'
      ? p.action
      : { intent: p.action, thresholdPx: p.threshold },
});
function decode(raw: string | null): Patch[] {
  if (raw === null) return [];
  const v: unknown = JSON.parse(raw);
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error('Invalid preferences');
  const data = v as { version?: unknown; patches?: unknown };
  if (data.version !== 1 || !Array.isArray(data.patches) || data.patches.length > 65)
    throw Error('Invalid preferences');
  const seen = new Set<string>();
  return data.patches.map((item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error('Invalid patch');
    const p = item as Patch;
    if (
      Object.keys(p).sort().join(',') !== 'action,scope,slot,threshold' ||
      !['tile', 'world'].includes(p.scope) ||
      !validSlot(p.slot) ||
      !['dig', 'fill', 'disabled', 'inherit'].includes(p.action) ||
      !Number.isInteger(p.threshold) ||
      p.threshold < 1 ||
      p.threshold > 24 ||
      (p.scope === 'world' && p.slot !== 0)
    )
      throw Error('Invalid patch');
    const id = rule(p).id;
    if (seen.has(id)) throw Error('Duplicate patch');
    seen.add(id);
    return { scope: p.scope, slot: p.slot, action: p.action, threshold: p.threshold };
  });
}
function compile(patches: Patch[], serial: number) {
  let profile: InteractionProfile = {
    revision: String(serial),
    bindings: [
      {
        id: 'default',
        scope: { kind: 'default' },
        part: 'tile',
        trigger: 'drag',
        behavior: { intent: 'active-tool', thresholdPx: 3 },
      },
    ],
  };
  for (const p of patches) profile = patchInteractionProfile(profile, rule(p), String(serial));
  return compileInteractionProfile(profile);
}

/** Local proposals only: caller must still authorize and validate world state. */
export function createInspectorModel(world: string, storage?: Store) {
  if (!world.trim()) throw Error('A stable world identifier is required');
  const key = `spillway.interaction.v1:${encodeURIComponent(world)}`;
  let patches: Patch[] = [],
    raw: string | null = null,
    serial = 1,
    notice = '',
    selected = 27,
    tool: Tool = 'dig';
  let persistent = !!storage;
  let undo: Patch[][] = [];
  let capture:
    | {
        gesture: InteractionGesture;
        slot: number;
        tool: Tool;
        x: number;
        y: number;
        revision: number;
        serial: number;
        raw: string | null;
      }
    | undefined;
  let profile = compile(patches, serial);
  const clone = (p: Patch[]) => p.map((x) => ({ ...x }));
  function load() {
    if (!storage || !persistent) return;
    try {
      const next = storage.getItem(key);
      if (next === raw) return;
      const decoded = decode(next);
      raw = next;
      patches = decoded;
      serial++;
      profile = compile(patches, serial);
      undo = [];
      capture = undefined;
      notice = 'Controls updated from this tab.';
    } catch {
      capture = undefined;
      notice = 'Saved controls unavailable or invalid; local defaults retained.';
    }
  }
  try {
    raw = storage?.getItem(key) ?? null;
  } catch {
    persistent = false;
    notice = 'Storage unavailable; controls are temporary.';
  }
  try {
    patches = decode(raw);
    profile = compile(patches, serial);
  } catch {
    notice = 'Invalid saved controls; using defaults until Apply or Reset.';
  }
  function save(next: Patch[]) {
    load();
    undo.push(clone(patches));
    if (undo.length > 32) undo.shift();
    patches = clone(next);
    serial++;
    profile = compile(patches, serial);
    capture = undefined;
    // A nonce makes even a change followed by undo observable to another mounted instance.
    raw = JSON.stringify({ version: 1, nonce: `${Date.now()}-${Math.random()}`, patches });
    try {
      if (storage && persistent) {
        storage.setItem(key, raw);
        notice = 'Saved for this tab and world.';
      } else notice = 'Storage unavailable; controls are temporary.';
    } catch {
      persistent = false;
      notice = 'Storage unavailable; controls are temporary.';
    }
  }
  function patch(scope: Scope, action: Action, threshold: number) {
    if (
      !['tile', 'world'].includes(scope) ||
      !['dig', 'fill', 'disabled', 'inherit'].includes(action) ||
      !Number.isInteger(threshold) ||
      threshold < 1 ||
      threshold > 24
    )
      return;
    load();
    const p: Patch = { scope, slot: scope === 'world' ? 0 : selected, action, threshold };
    const id = rule(p).id;
    save([...patches.filter((v) => rule(v).id !== id), p]);
  }
  function preview(scope: Scope, action: Action, threshold: number, slot = selected) {
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > 24) return 'Invalid threshold';
    const p: Patch = { scope, slot: scope === 'world' ? 0 : selected, action, threshold };
    const next = compileInteractionProfile(patchInteractionProfile(profile.profile, rule(p), 'preview'));
    return describe(next, slot);
  }
  function describe(p: ReturnType<typeof compile>, slot: number) {
    const result = p.resolve(target(slot));
    if (result.status !== 'resolved') return result.status;
    const b = result.winner.behavior;
    return `${b.intent === 'active-tool' ? `active tool (${tool})` : b.intent} · ${b.thresholdPx ?? 0}px · ${result.winner.scope.kind}`;
  }
  function select(slot: number, nextTool: Tool) {
    if (!validSlot(slot) || !['dig', 'fill'].includes(nextTool)) return;
    selected = slot;
    tool = nextTool;
  }
  function begin(slot: number, nextTool: Tool, x: number, y: number, revision: number) {
    capture = undefined;
    load();
    if (
      !validSlot(slot) ||
      !['dig', 'fill'].includes(nextTool) ||
      ![x, y].every(Number.isFinite) ||
      !Number.isSafeInteger(revision)
    )
      return;
    select(slot, nextTool);
    const resolved = profile.resolve(target(slot));
    if (resolved.status !== 'resolved') return;
    if (!['active-tool', 'dig', 'fill'].includes(resolved.winner.behavior.intent)) return;
    const gesture = beginInteraction(resolved, {
      pointerId: 1,
      generation: 1,
      head: revision,
      x,
      y,
      logical: slot,
      value: slot,
    });
    capture = { gesture, slot, tool: nextTool, x, y, revision, serial, raw };
  }
  function end(slot: number, x: number, y: number, revision: number): Tool | undefined {
    const c = capture;
    capture = undefined;
    if (!c) return;
    // Re-read storage even when another instance edited and restored the same patch.
    if (storage && persistent) {
      try {
        if (storage.getItem(key) !== c.raw) {
          load();
          return;
        }
      } catch {
        return;
      }
    }
    if (
      !validSlot(slot) ||
      ![x, y].every(Number.isFinite) ||
      revision !== c.revision ||
      c.serial !== serial ||
      tool !== c.tool
    )
      return;
    // Only carry a gesture across tiles governed by the same binding. A
    // disabled destination or a local override must not inherit a foreign drag.
    if (slot !== c.slot) {
      const origin = profile.resolve(target(c.slot)),
        destination = profile.resolve(target(slot));
      if (
        origin.status !== 'resolved' ||
        destination.status !== 'resolved' ||
        origin.winner.id !== destination.winner.id
      )
        return;
    }
    const result = c.gesture.sample({
      phase: 'release',
      pointerId: 1,
      generation: 1,
      head: revision,
      x,
      y,
      logical: slot,
    });
    if (x === c.x && y === c.y) return c.tool; // A click retains the press-time tool, unless resolution was disabled.
    if (result.phase !== 'propose') return;
    const intent = result.capture.binding.behavior.intent;
    return intent === 'active-tool' ? c.tool : intent === 'dig' || intent === 'fill' ? intent : undefined;
  }
  function reset() {
    save([]);
  }
  function restore(scope: Scope) {
    load();
    const id = scope === 'world' ? 'world' : `tile:${selected}`;
    save(patches.filter((p) => rule(p).id !== id));
  }
  function undoEdit() {
    load();
    const previous = undo.pop();
    if (!previous) return;
    const remaining = undo;
    save(previous);
    undo = remaining;
    undo.pop();
  }
  return {
    select,
    begin,
    end,
    cancel() {
      capture?.gesture.cancel('cancel');
      capture = undefined;
    },
    patch,
    preview,
    describe: (slot = selected) => describe(profile, slot),
    reset,
    restore,
    undo: undoEdit,
    state: () => ({ selected, tool, notice, canUndo: undo.length > 0, patches: clone(patches) }),
    sync: load,
  };
}
