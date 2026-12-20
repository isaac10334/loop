/** Only personal controls live here. No document, audition, history or other pane writes. */
import { pitches } from "./domain.js";
import { personal, rule, type Actor, type LocalPatch } from "./profile.js";

const storageKey = (actor: Actor) => `loop.workbench.roll.v1:${actor}`;

function valid(patch: LocalPatch, actor: Actor) {
  const { scope, key, part, action, grab, threshold, step, fine } = patch;
  return typeof key === "string" && !!key.trim() &&
    (scope === "object" || (scope === "pane" && key === actor) || (scope === "editor" && key === "roll") ||
      (scope === "region" && pitches.some(pitch => String(pitch) === key))) &&
    ["body", "left", "right", "dial"].includes(part) &&
    ["move", "trim", "resize", "velocity", "disabled", "inherit"].includes(action) &&
    Number.isInteger(grab) && grab >= 1 && grab <= 32 && Number.isInteger(threshold) && threshold >= 1 && threshold <= 24 &&
    [1, 0.5, 0.25].includes(step) && [0.1, 0.25, 0.5].includes(fine) && Object.keys(patch).length === 8;
}

export function decodePreferences(actor: Actor, raw: string) {
  const { revision, anchor, patches: records } = JSON.parse(raw);
  if (!Number.isSafeInteger(revision) || revision < 1 || revision >= Number.MAX_SAFE_INTEGER ||
      (anchor !== "Pointer" && anchor !== "Center") || !Array.isArray(records)) throw Error("Invalid controls");
  const patches = new Map<string, LocalPatch>();
  for (const patch of records) {
    if (!valid(patch, actor)) throw Error("Invalid patch");
    const id = rule(patch).id;
    if (patches.has(id)) throw Error("Duplicate patch");
    patches.set(id, patch);
  }
  return { patches, anchor: String(anchor), profile: personal(actor, patches.values(), revision), notice: "" };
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
  return { patches: new Map<string, LocalPatch>(), anchor: "Pointer", profile: personal(actor), notice };
}

export function savePreferences(view: ReturnType<typeof loadPreferences> & { actor: Actor }) {
  const { actor, anchor, patches } = view;
  const revision = Number(view.profile.profile.revision) + 1;
  view.profile = personal(actor, patches.values(), revision);
  try {
    localStorage.setItem(storageKey(actor), JSON.stringify({ revision, anchor, patches: [...patches.values()] }));
    view.notice = "Saved on this device.";
  } catch { view.notice = "Could not save. Controls are temporary."; }
}
