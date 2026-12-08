/**
 * Portable contract for focus-safe high-frequency live readouts (60-240 Hz).
 * Readouts patch existing leaf `metric` or `text` nodes in-place without
 * rebuilding sibling controls or moving focus. Plain data only; no HTML/CSS/URLs.
 */

const encoder = new TextEncoder();
const keyPattern = /^[\w:./-]{1,120}$/;

/** Semantic node types eligible for in-place high-frequency readout patches. */
export const LIVE_READOUT_NODE_TYPES = Object.freeze(["metric", "text"] as const);
export type LiveReadoutNodeType = (typeof LIVE_READOUT_NODE_TYPES)[number];

/**
 * Targeted plain-text update for an existing leaf `metric` or `text` node
 * in the active semantic frame.
 */
export interface LiveReadoutPatch {
  /** Key of an existing leaf `metric` or `text` node in the current frame. */
  readonly key: string;
  /** Plain text value written in-place (<= 1024 UTF-8 bytes). */
  readonly text: string;
  /** Optional accessible label update (<= 256 UTF-8 bytes). */
  readonly label?: string;
}

/** Configuration for a scope-bound live-readout channel. */
export interface LiveReadoutOptions {
  /** Maximum flush rate in Hz (default 60; range 1..240). */
  readonly maxHz?: number;
  /** Maximum flush rate in Hz when reduced-motion is active (default 4; range 1..30). */
  readonly reducedMotionMaxHz?: number;
  /** Accessible aria-live politeness for patched readout nodes (default `"off"`). */
  readonly live?: "off" | "polite";
  /** Maximum distinct keys buffered per flush cycle (default 64; range 1..256). */
  readonly maxKeys?: number;
  /** Cooperative disposal signal; aborting disposes the channel synchronously. */
  readonly signal?: AbortSignal;
}

/** Resolved, validated live-readout options (excluding the AbortSignal). */
export interface NormalizedLiveReadoutOptions {
  readonly maxHz: number;
  readonly reducedMotionMaxHz: number;
  readonly live: "off" | "polite";
  readonly maxKeys: number;
}

/** Inspection snapshot containing no DOM references or authority. */
export interface LiveReadoutDiagnostics {
  readonly closed: boolean;
  readonly bufferedKeys: number;
  readonly scheduled: boolean;
  readonly appliedUpdates: number;
  readonly coalescedUpdates: number;
  readonly droppedUpdates: number;
  readonly effectiveMaxHz: number;
  readonly reducedMotion: boolean;
}

/**
 * Focus-safe high-frequency readout channel bound to a semantic surface and scope.
 * Repeated writes to the same key coalesce before the next scheduled flush.
 */
export interface LiveReadoutChannel {
  /**
   * Buffer a targeted in-place patch for a `metric` or `text` node.
   * Rejects malformed patches, interactive/non-readout targets, buffer overflow,
   * or writes after disposal.
   */
  update(patch: LiveReadoutPatch): void;
  /** Buffer a bounded batch of patches; validates all entries before enqueueing. */
  updateMany(patches: readonly LiveReadoutPatch[]): void;
  /** Snapshot of channel health and counters; carries no live handles. */
  inspect(): LiveReadoutDiagnostics;
  /** Idempotent synchronous teardown: cancels scheduled flushes and detaches listeners. */
  dispose(): void;
}

/** Validate and detach a plain live-readout patch without invoking accessors. */
export function validateLiveReadoutPatch(value: unknown): LiveReadoutPatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Expected a live readout patch object");
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError("Live readout patch must be a plain object");
  }
  if (Object.getOwnPropertySymbols(value).length) {
    throw new TypeError("Live readout patch cannot have symbol properties");
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const [prop, descriptor] of Object.entries(descriptors)) {
    if (!["key", "text", "label"].includes(prop)) {
      throw new TypeError(`Unknown live readout patch property: ${prop}`);
    }
    if (!descriptor.enumerable || !("value" in descriptor)) {
      throw new TypeError("Live readout patch accessors are forbidden");
    }
  }
  const key = descriptors.key?.value;
  const text = descriptors.text?.value;
  const label = descriptors.label?.value;
  if (typeof key !== "string" || !keyPattern.test(key)) {
    throw new TypeError("Invalid live readout key");
  }
  if (typeof text !== "string" || encoder.encode(text).byteLength > 1024) {
    throw new TypeError("Live readout text must be a string <= 1024 UTF-8 bytes");
  }
  if (label !== undefined && (typeof label !== "string" || encoder.encode(label).byteLength > 256)) {
    throw new TypeError("Live readout label must be a string <= 256 UTF-8 bytes");
  }
  return label === undefined ? { key, text } : { key, text, label };
}

/** Validate and normalize live-readout channel options. */
export function validateLiveReadoutOptions(
  options: LiveReadoutOptions = {},
): NormalizedLiveReadoutOptions {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("Expected live readout options object");
  }
  const allowed = new Set(["maxHz", "reducedMotionMaxHz", "live", "maxKeys", "signal"]);
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) throw new TypeError(`Unknown live readout option: ${key}`);
  }
  const maxHz = options.maxHz ?? 60;
  if (typeof maxHz !== "number" || !Number.isFinite(maxHz) || maxHz < 1 || maxHz > 240) {
    throw new TypeError("maxHz must be a finite number in 1..240");
  }
  const reducedMotionMaxHz = options.reducedMotionMaxHz ?? 4;
  if (
    typeof reducedMotionMaxHz !== "number" ||
    !Number.isFinite(reducedMotionMaxHz) ||
    reducedMotionMaxHz < 1 ||
    reducedMotionMaxHz > 30
  ) {
    throw new TypeError("reducedMotionMaxHz must be a finite number in 1..30");
  }
  const live = options.live ?? "off";
  if (live !== "off" && live !== "polite") {
    throw new TypeError('live must be "off" or "polite"');
  }
  const maxKeys = options.maxKeys ?? 64;
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 1 || maxKeys > 256) {
    throw new TypeError("maxKeys must be an integer in 1..256");
  }
  return { maxHz, reducedMotionMaxHz, live, maxKeys };
}
