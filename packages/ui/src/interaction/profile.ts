/** Personal bindings are data. Names identify proposed intents, never grants. */

/** Regions use the logical press position on a lane, in [start, end). */
export type InteractionScope =
  | { readonly kind: "default" | "preset" }
  | { readonly kind: "object" | "pane" | "editor"; readonly id: string }
  | { readonly kind: "region"; readonly lane: string; readonly start: number; readonly end: number };

/** Numeric drag settings. The host maps intent to a separately validated operation. */
export interface InteractionBehavior {
  readonly intent: string;
  /** Default: logical coordinate delta. Screen axes use presentation pixels. */
  readonly axis?: "logical" | "x" | "y";
  readonly scale?: number;
  readonly thresholdPx?: number;
  readonly grabPx?: number;
  /** Snap displacement relative to the captured base, not absolute project time. */
  readonly step?: number;
  readonly bypassModifier?: string;
  readonly fineModifier?: string;
  /** Multiplier on displacement while fineModifier is down. Default: 0.1. */
  readonly fineScale?: number;
}

/** Stable ID for updating a single rule. Inherit falls through; disabled stops lookup. */
export interface InteractionBinding {
  readonly id: string;
  readonly scope: InteractionScope;
  readonly part: string;
  readonly trigger: string;
  readonly behavior: InteractionBehavior | "disabled" | "inherit";
}

/** Host-pinned personal version, independent of the edited document's head. */
export interface InteractionProfile {
  readonly revision: string;
  readonly bindings: readonly InteractionBinding[];
}

/** Presented semantics at press time. The host routes protected input first. */
export interface InteractionTarget {
  readonly object: string;
  readonly pane: string;
  readonly editor: string;
  readonly lane: string;
  readonly position: number;
  readonly part: string;
  readonly trigger: string;
  readonly owner?: "text" | "ime" | "modal" | "recovery";
}

/** Explanation for a rule on the requested trigger, including losing candidates. */
export interface InteractionContender {
  readonly binding: InteractionBinding;
  readonly reason: "owner" | "part" | "scope" | "inherit" | "overridden" | "conflict" | "disabled" | "winner";
}

/** Only a resolved interaction can start a capture. Conflict never uses import order. */
export type InteractionResolution = {
  readonly revision: string;
  readonly target: InteractionTarget;
  readonly contenders: readonly InteractionContender[];
} & (
  | { readonly status: "resolved"; readonly winner: InteractionBinding & { readonly behavior: InteractionBehavior } }
  | { readonly status: "blocked" | "conflict" | "disabled" | "unbound"; readonly winner?: never }
);

const priority = { object: 0, region: 1, pane: 2, editor: 3, preset: 4, default: 5 };

function matches(scope: InteractionScope, target: InteractionTarget): boolean {
  switch (scope.kind) {
    case "default":
    case "preset": return true;
    case "region": return scope.lane === target.lane && scope.start <= target.position && target.position < scope.end;
    default: return scope.id === target[scope.kind];
  }
}

function fields(value: object, keys: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !keys.includes(key)))
    throw new TypeError("Invalid interaction fields");
}

function names(...values: string[]) {
  if (values.some(value => typeof value !== "string" || !value.trim()))
    throw new TypeError("Expected nonempty interaction identifier");
}

function validateScope(scope: InteractionScope) {
  switch (scope.kind) {
    case "object":
    case "pane":
    case "editor":
      fields(scope, ["kind", "id"]);
      names(scope.id);
      break;
    case "region":
      fields(scope, ["kind", "lane", "start", "end"]);
      names(scope.lane);
      if (!Number.isFinite(scope.start) || !Number.isFinite(scope.end) || scope.start >= scope.end)
        throw new TypeError("Invalid interaction region");
      break;
    case "preset":
    case "default":
      fields(scope, ["kind"]);
      break;
    default: throw new TypeError("Invalid interaction scope");
  }
}

function validateBehavior(b: InteractionBinding["behavior"]) {
  if (b === "inherit" || b === "disabled") return;
  fields(b, ["intent", "axis", "scale", "thresholdPx", "grabPx", "step", "bypassModifier", "fineModifier", "fineScale"]);
  names(b.intent);
  if (b.bypassModifier !== undefined) names(b.bypassModifier);
  if (b.fineModifier !== undefined) names(b.fineModifier);
  if ((b.axis !== undefined && !["logical", "x", "y"].includes(b.axis)) ||
      (b.scale !== undefined && !Number.isFinite(b.scale)) ||
      [b.step, b.fineScale].some(v => v !== undefined && (!Number.isFinite(v) || v <= 0)) ||
      [b.thresholdPx, b.grabPx].some(v => v !== undefined && (!Number.isFinite(v) || v < 0)))
    throw new TypeError("Invalid interaction behavior");
  Object.freeze(b);
}

/** Validate a detached snapshot, so neither edits nor inspector output retune a capture. */
function snapshot(input: InteractionProfile): InteractionProfile {
  const profile = structuredClone(input);
  fields(profile, ["revision", "bindings"]);
  names(profile.revision);
  if (!Array.isArray(profile.bindings)) throw new TypeError("Expected interaction bindings");
  const ids = new Set<string>();
  for (const binding of profile.bindings) {
    fields(binding, ["id", "part", "trigger", "behavior", "scope"]);
    names(binding.id, binding.part, binding.trigger);
    if (ids.has(binding.id)) throw new TypeError("Duplicate interaction binding");
    ids.add(binding.id);
    validateScope(binding.scope);
    validateBehavior(binding.behavior);
    Object.freeze(binding.scope);
    Object.freeze(binding);
  }
  Object.freeze(profile.bindings);
  return Object.freeze(profile);
}

/** Compile once per profile change. Lookup considers only this trigger, never document objects. */
export function compileInteractionProfile(input: InteractionProfile) {
  const profile = snapshot(input);
  const triggers = new Map<string, InteractionBinding[]>();
  for (const binding of profile.bindings) {
    const bucket = triggers.get(binding.trigger) ?? [];
    bucket.push(binding);
    triggers.set(binding.trigger, bucket);
  }
  for (const rules of triggers.values())
    rules.sort((a, b) => priority[a.scope.kind] - priority[b.scope.kind]);

  function resolve(input: InteractionTarget): InteractionResolution {
    const target = Object.freeze({ ...input });
    names(target.object, target.pane, target.editor, target.lane, target.part, target.trigger);
    if (!Number.isFinite(target.position)) throw new TypeError("Invalid interaction position");
    const rules = triggers.get(target.trigger) ?? [];
    const eligible = rules.filter(rule => rule.part === target.part &&
      rule.behavior !== "inherit" && matches(rule.scope, target));
    const first = eligible[0];
    const conflict = first && first.scope.kind === eligible[1]?.scope.kind;
    const blocked = target.owner !== undefined;
    function explain(binding: InteractionBinding): InteractionContender["reason"] {
      if (blocked) return "owner";
      if (binding.part !== target.part) return "part";
      if (!matches(binding.scope, target)) return "scope";
      if (binding.behavior === "inherit") return "inherit";
      if (binding.scope.kind !== first.scope.kind) return "overridden";
      if (conflict) return "conflict";
      return binding.behavior === "disabled" ? "disabled" : "winner";
    }
    const contenders = rules.map(binding => ({ binding, reason: explain(binding) }));
    const context = { target, revision: profile.revision, contenders };
    if (blocked) return { ...context, status: "blocked" };
    if (!first) return { ...context, status: "unbound" };
    if (conflict) return { ...context, status: "conflict" };
    if (typeof first.behavior === "string") return { ...context, status: "disabled" };
    return { ...context, status: "resolved", winner: Object.freeze({ ...first, behavior: first.behavior }) };
  }
  return { profile, resolve };
}

/** Replace behavior by ID, or supply a complete binding to add or retarget a rule. */
export type InteractionPatch = InteractionBinding | Pick<InteractionBinding, "id" | "behavior">;

/** Return a new validated version. A partial patch must name an existing binding. */
export function patchInteractionProfile(profile: InteractionProfile, patch: InteractionPatch, revision: string): InteractionProfile {
  const bindings = [...profile.bindings];
  const index = bindings.findIndex(rule => rule.id === patch.id);
  if (index < 0) {
    if (!("scope" in patch)) throw new TypeError("Unknown interaction binding");
    bindings.push(patch);
  } else {
    bindings[index] = { ...bindings[index], ...patch };
  }
  return snapshot({ revision, bindings });
}

// Only validated, fixed-schema records reach this comparison. Ignore object key order.
function fingerprint(binding?: InteractionBinding) {
  return JSON.stringify(binding, (_key, value) => value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : value);
}

/** Three-way update by stable binding ID. Keep local data on conflict; review IDs before adopting. */
export function mergeInteractionProfiles(base: InteractionProfile, local: InteractionProfile, upstream: InteractionProfile, revision: string) {
  const [before, mine, theirs] = [base, local, upstream].map(profile =>
    new Map(snapshot(profile).bindings.map(binding => [binding.id, binding])));
  const conflicts: string[] = [];
  const bindings: InteractionBinding[] = [];
  for (const id of new Set([...mine.keys(), ...theirs.keys()])) {
    const old = fingerprint(before.get(id));
    const a = fingerprint(mine.get(id));
    const b = fingerprint(theirs.get(id));
    if (a !== old && b !== old && a !== b) conflicts.push(id);
    const chosen = a === old ? theirs.get(id) : mine.get(id);
    if (chosen) bindings.push(chosen);
  }
  return { profile: snapshot({ revision, bindings }), conflicts };
}
