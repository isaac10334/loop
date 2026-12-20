/** Only personal controls live here. No document, audition, history or other pane writes. */
import { pitches } from "./domain.js";
import { nextRevision, personal, rule, type Actor, type LocalPatch } from "./profile.js";
import { forkLayers, validateFork, type Fork } from "./fork.js";

const utf8 = new TextEncoder();
export function bounded(text: string, bytes = 65536) {
  return text.length <= bytes && utf8.encode(text).byteLength <= bytes;
}
// Keep room for the larger of the transfer/storage envelopes, including
// an upstream conflict and a full-width revision. Bound before mutating.
export function fits(patches: Map<string, LocalPatch>) {
  return patches.size <= 256 && bounded(JSON.stringify([...patches.values()]), 65024);
}

const storageKey = (actor: Actor) => `loop.workbench.roll.v1:${actor}`;

function valid(patch: LocalPatch, actor: Actor) {
  const { scope, key, part, action, grab, threshold, step, fine } = patch;
  return typeof key === "string" && key.length <= 128 && !!key.trim() &&
    (scope === "object" || (scope === "pane" && key === actor) || (scope === "editor" && key === "roll") ||
      (scope === "region" && pitches.some(pitch => String(pitch) === key))) &&
    ["body", "left", "right", "dial"].includes(part) &&
    ["move", "trim", "resize", "velocity", "disabled", "inherit"].includes(action) &&
    Number.isInteger(grab) && grab >= 1 && grab <= 32 && Number.isInteger(threshold) && threshold >= 1 && threshold <= 24 &&
    [1, 0.5, 0.25].includes(step) && [0.1, 0.25, 0.5].includes(fine) && Object.keys(patch).length === 8;
}

export function decodePreferences(actor: Actor, raw: string) {
  if (!bounded(raw)) throw Error("Controls exceed 64 KiB");
  const { revision, anchor, patches: records, fork: data } = JSON.parse(raw);
  const fork = validateFork(data);
  if (!Number.isSafeInteger(revision) || revision < 1 || revision >= Number.MAX_SAFE_INTEGER ||
      (anchor !== "Pointer" && anchor !== "Center") || !Array.isArray(records) || records.length > 256) throw Error("Invalid controls");
  const patches = new Map<string, LocalPatch>();
  for (const patch of records) {
    if (!valid(patch, actor)) throw Error("Invalid patch");
    const id = rule(patch).id;
    if (patches.has(id)) throw Error("Duplicate patch");
    patches.set(id, patch);
  }
  if (!fits(patches)) throw Error("Profile too large for rollback");
  if (fork?.conflicts.some(id => !patches.has(id))) throw Error("Invalid conflict");
  return { patches, anchor: String(anchor), fork, profile: personal(actor, forkLayers(fork, patches), revision), notice: "" };
}

export function loadPreferences(actor: Actor) {
  let notice = "";
  try {
    const raw = localStorage.getItem(storageKey(actor));
    if (raw !== null) {
      try { return decodePreferences(actor, raw); }
      catch { notice = "Invalid saved controls. Using defaults; Apply or Reset to replace."; }
    }
  } catch { notice = "Storage unavailable. Controls are temporary."; }
  return { patches: new Map<string, LocalPatch>(), anchor: "Pointer", fork: undefined as Fork | undefined, profile: personal(actor), notice };
}

export function savePreferences(view: ReturnType<typeof loadPreferences> & { actor: Actor }) {
  const { actor, anchor, patches, fork } = view;
  const revision = nextRevision(view.profile.profile);
  view.profile = personal(actor, forkLayers(fork, patches), revision);
  try {
    localStorage.setItem(storageKey(actor), JSON.stringify({ revision, anchor, patches: [...patches.values()], fork }));
    view.notice = "Saved on this device.";
  } catch { view.notice = "Could not save. Controls are temporary."; }
}
