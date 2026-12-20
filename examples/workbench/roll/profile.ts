/** Product policy stays here, not in the portable resolver. */
import {
  beginInteraction, compileInteractionProfile, interactionPart, patchInteractionProfile,
  type InteractionBinding, type InteractionProfile, type InteractionScope, type InteractionTarget,
  type InteractionCancelReason, type InteractionCapture, type InteractionResult, type InteractionSample,
} from "@loop-kit/ui";
import { applyRoll, editNote, interpret, type RollNote } from "./domain.js";

export type Part = "left" | "right" | "body" | "dial";
export type Personal = ReturnType<typeof compileInteractionProfile>;
export type Actor = "A" | "B";
export type Settings = {
  action: string; grab: number; threshold: number; step: number; fine: number;
  scope: "object" | "region" | "pane" | "editor";
};
export const defaults: Settings = { action: "move", grab: 8, threshold: 3, step: 1, fine: 0.1, scope: "object" };

/** Persist controls and their stable anchor, never a note, screen position or executable binding. */
export type LocalPatch = Settings & { key: string; part: string };
export function patchFor(settings: Settings, target: InteractionTarget): LocalPatch {
  const key = settings.scope === "region" ? target.lane : target[settings.scope];
  return { ...settings, key, part: target.part };
}

export function rule({ action, threshold, step, fine, grab, key, part, scope: kind }: LocalPatch): InteractionBinding {
  const scope: InteractionScope = kind === "region"
    ? { kind, lane: key, start: 9, end: 13 } : { kind, id: key };
  return {
    id: `${kind}/${key}/${part}`, scope, part, trigger: "drag",
    behavior: action === "inherit" || action === "disabled" ? action : {
      intent: action, thresholdPx: threshold, grabPx: grab, fineModifier: "Shift", fineScale: fine,
      ...(action === "velocity" ? { axis: "y", scale: -1 } : { step, bypassModifier: "Alt" }),
    },
  };
}

export function at(note: RollNote, pane: Actor, part: Part, position: number): InteractionTarget {
  return { object: note.id, pane, editor: "roll", lane: String(note.pitch), position, part, trigger: "drag" };
}

export function personal(pane: Actor, patches: Iterable<LocalPatch> = [], revision = 1): Personal {
  const bindings = new Map<string, InteractionBinding>();
  for (const [part, action] of [["body", "move"], ["left", "trim"], ["right", "resize"], ["dial", "velocity"]] as const) {
    const id = `default/${part}`;
    bindings.set(id, { ...rule({ ...defaults, action, part, key: "" }), id, scope: { kind: "default" } });
  }
  function put(binding: InteractionBinding) { bindings.set(binding.id, binding); }
  if (pane === "A") put(rule({ ...defaults, scope: "region", action: "velocity", part: "body", key: "64" }));
  for (const patch of patches) put(rule(patch));
  return compileInteractionProfile({ revision: String(revision), bindings: [...bindings.values()] });
}

// Local display sequence only. A captured gesture holds its immutable profile,
// not a lookup by this number. Keep previews and saves on the same sequence.
export function nextRevision(profile: InteractionProfile) {
  const next = Number(profile.revision) + 1;
  return next >= Number.MAX_SAFE_INTEGER ? 1 : next;
}

export function change(profile: InteractionProfile, target: InteractionTarget, settings: Settings) {
  return compileInteractionProfile(patchInteractionProfile(profile, rule(patchFor(settings, target)), String(nextRevision(profile))));
}

/** Resolve each edge's local hit width without letting a body override swallow the handles. */
export function hit(profile: Personal, actor: Actor, note: RollNote, position: number, scale: number) {
  const width = note.length * scale;
  const offset = Math.max(0, Math.min(width, (position - note.start) * scale));
  const edge = offset < width / 2 ? "left" : "right";
  const widthRule = profile.resolve(at(note, actor, edge, position));
  const part = interactionPart(offset, width, widthRule.winner?.behavior.grabPx ?? defaults.grab);
  return part === edge ? widthRule : profile.resolve(at(note, actor, part, position));
}

export function baseValue(note: RollNote, intent: string) {
  return intent === "velocity" ? note.velocity : intent === "resize" ? note.length : note.start;
}

/** The inspector runs a real release on a disposable copy using the same operation. */
export function practice(profile: Personal, note: RollNote, target: InteractionTarget, dx: number, dy: number, scale: number) {
  const resolution = profile.resolve(target);
  if (resolution.status !== "resolved") return resolution.status;
  const { intent } = resolution.winner.behavior;
  const base = { pointerId: 1, generation: 1, head: 0, x: 0, y: 0, logical: target.position, value: baseValue(note, intent) };
  const result = beginInteraction(resolution, base).sample({
    ...base, phase: "release", x: dx, y: dy, logical: target.position + dx / scale,
  });
  return scratch(note, result);
}

function scratch(note: RollNote, result: InteractionResult, pitch?: number) {
  const { intent } = result.capture.binding.behavior;
  if (result.phase === "cancelled") return `${intent}: cancelled · ${result.reason}`;
  if (result.phase !== "propose" && result.phase !== "stale") return `${intent}: ${result.phase}`;
  const draft = interpret(note, intent, result.value);
  if (pitch !== undefined) draft.pitch = pitch;
  const show = (n: RollNote) => `${n.start} + ${n.length} · v${n.velocity}` + (pitch === undefined ? "" : ` · key ${n.pitch}`);
  if (result.phase === "stale") return `${intent}: stale draft · ${show(draft)}`;
  const command = editNote(note, draft);
  if (!command) return `${intent}: unchanged`;
  const after = applyRoll({ notes: [note] }, command).state.notes[0];
  return `${intent} · ${show(after)}`;
}

/** Bounded session-only evidence. The persisted controls never contain gestures. */
export type Trace = {
  actor: Actor; note: RollNote; profile: Personal; scale: number; capture: InteractionCapture;
  samples: InteractionSample[]; cancelled?: InteractionCancelReason; dropPitch?: number;
};

/** Re-hit at press scale, then feed the original logical samples, including zoom, modifiers and release.
 * A drop replays its note proposal only; it cannot confirm a transfer or audition sound. */
export function replay(trace: Trace, profile: Personal) {
  const { actor, note, capture: { base, target }, scale } = trace;
  const choice = target.part === "dial" ? profile.resolve(target) : hit(profile, actor, note, base.logical, scale);
  if (choice.status !== "resolved") return `${choice.target.part}: ${choice.status}`;
  const gesture = beginInteraction(choice, { ...base, value: baseValue(note, choice.winner.behavior.intent) });
  let result: InteractionResult | undefined;
  for (const point of trace.samples) result = gesture.sample(point);
  if (trace.cancelled) result = gesture.cancel(trace.cancelled);
  if (!result || (!trace.cancelled && !result.release)) return "Incomplete capture";
  return `${choice.winner.id} → ${scratch(note, result, trace.dropPitch)}`;
}
