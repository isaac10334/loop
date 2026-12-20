/** Single-pointer interpretation only. Hosts own capture, transforms and commands. */
import type { InteractionResolution } from "./profile.js";

type Resolved = Extract<InteractionResolution, { status: "resolved" }>;

/** One observed point. Supply logical under the pointer using the current transform. */
export interface InteractionPoint {
  readonly pointerId: number;
  /** Replace the generation whenever the captured target is replaced. */
  readonly generation: number;
  readonly head: string | number;
  readonly x: number;
  readonly y: number;
  readonly logical: number;
  readonly modifiers?: readonly string[];
}

/** Ordered observations, including the actual release even without a preceding move. */
export interface InteractionSample extends InteractionPoint {
  readonly phase: "move" | "release";
}

/** Press-time data. Capture is local to one gesture and conveys no authority. */
export interface InteractionCapture {
  readonly target: Resolved["target"];
  readonly binding: Resolved["winner"];
  readonly revision: string;
  readonly base: InteractionPoint & { readonly value: number };
  /** Logical pointer minus original value. */
  readonly grabOffset: number;
}

/** Host lifecycle signals. Cancel promptly, even when no more samples arrive. */
export type InteractionCancelReason = "escape" | "blur" | "lost-capture" | "revoked" | "replaced" | "removed" | "cancel";

/** Only propose may enter host validation. Stale preserves the draft for comparison. */
export type InteractionResult = {
  readonly capture: InteractionCapture;
  readonly head: string | number;
  readonly value: number;
  readonly release?: InteractionSample;
} & (
  | { readonly phase: "pending" | "preview" | "ignored" }
  | { readonly phase: "propose" | "stale"; readonly release: InteractionSample }
  | { readonly phase: "cancelled"; readonly reason: InteractionCancelReason | "invalid" | "threshold" }
);

/** One terminal event at most. After it all further samples and cancellations are ignored. */
export interface InteractionGesture {
  readonly capture: InteractionCapture;
  sample(input: InteractionSample): InteractionResult;
  cancel(reason: InteractionCancelReason): InteractionResult;
}

/** Split a presented span into two grab areas and a reachable central third on short spans. */
export function interactionPart(offsetPx: number, widthPx: number, grabPx: number): "left" | "body" | "right" {
  if (![offsetPx, widthPx, grabPx].every(Number.isFinite) || widthPx <= 0 ||
      offsetPx < 0 || offsetPx > widthPx || grabPx < 0)
    throw new RangeError("Invalid interaction span");
  const edge = Math.min(grabPx, widthPx / 3);
  return offsetPx < edge ? "left" : offsetPx > widthPx - edge ? "right" : "body";
}

function valid(point: InteractionPoint) {
  return Number.isSafeInteger(point.pointerId) && Number.isSafeInteger(point.generation) &&
    (typeof point.head === "string" ? !!point.head.trim() : Number.isSafeInteger(point.head)) &&
    Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.logical) &&
    (point.modifiers === undefined || (Array.isArray(point.modifiers) && point.modifiers.every(m => typeof m === "string")));
}

function preserve<T extends InteractionPoint>(point: T): Readonly<T> {
  return Object.freeze({ ...point, modifiers: point.modifiers && Object.freeze([...point.modifiers]) });
}

/**
 * Begin with a resolved press and its accepted base. Invalid presses throw; bad
 * samples terminate without a proposal. Recheck authority, head and generation
 * atomically in the host before accepting a proposal. Never commit a preview.
 */
export function beginInteraction(resolution: Resolved, press: InteractionCapture["base"]): InteractionGesture {
  const grabOffset = press.logical - press.value;
  if (resolution.status !== "resolved" || !valid(press) || !Number.isFinite(press.value) || !Number.isFinite(grabOffset))
    throw new TypeError("Invalid interaction press");
  const base = preserve(press);
  const { target, revision, winner: binding } = resolution;
  const capture = Object.freeze({ target, revision, binding, base, grabOffset });
  const behavior = binding.behavior;
  let active = false;
  let closed = false;
  let head = base.head;
  let value = base.value;

  function ignored(): InteractionResult {
    return { phase: "ignored", capture, value, head };
  }

  function cancel(reason: InteractionCancelReason | "invalid" | "threshold", release?: InteractionSample): InteractionResult {
    if (closed) return ignored();
    closed = true;
    return { phase: "cancelled", reason, capture, value, head, release };
  }

  function sample(input: InteractionSample): InteractionResult {
    if (closed || input.pointerId !== base.pointerId) return ignored();
    if (!valid(input) || (input.phase !== "move" && input.phase !== "release")) return cancel("invalid");
    head = input.head;
    const release = input.phase === "release" ? preserve(input) : undefined;
    if (input.generation !== base.generation) return cancel("replaced", release);
    const dx = input.x - base.x;
    const dy = input.y - base.y;
    active ||= Math.hypot(dx, dy) >= (behavior.thresholdPx ?? 0);
    if (!active) return release ? cancel("threshold", release) : { phase: "pending", capture, value, head };

    const delta = behavior.axis === "x" ? dx : behavior.axis === "y" ? dy : input.logical - base.logical;
    const fine = behavior.fineModifier && input.modifiers?.includes(behavior.fineModifier);
    const bypass = behavior.bypassModifier && input.modifiers?.includes(behavior.bypassModifier);
    let displacement = delta * (behavior.scale ?? 1) * (fine ? behavior.fineScale ?? 0.1 : 1);
    if (behavior.step && !bypass) displacement = Math.round(displacement / behavior.step) * behavior.step;
    const next = base.value + displacement;
    if (!Number.isFinite(next)) return cancel("invalid", release);
    value = next;
    if (!release) return { phase: "preview", capture, value, head };
    closed = true;
    return { phase: head === base.head ? "propose" : "stale", capture, value, head, release };
  }
  return { capture, sample, cancel };
}
