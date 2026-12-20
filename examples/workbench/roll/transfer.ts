import { transferFormat, type Transfer } from "./fork.js";
import { bounded, decodePreferences } from "./preferences.js";
import type { Pane } from "./view.js";

/** Offline personal controls only. No project content or executable bindings. */
export function exportControls(pane: Pane): string {
  return JSON.stringify({
    format: transferFormat,
    actor: pane.actor,
    anchor: pane.anchor,
    patches: [...pane.patches.values()],
    ...(pane.fork ? { fork: pane.fork } : {}),
  } satisfies Transfer);
}
export function importControls(pane: Pane, raw: string) {
  if (!bounded(raw)) throw Error("Import exceeds 64 KiB");
  const data = JSON.parse(raw);
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    data.format !== transferFormat ||
    data.actor !== pane.actor ||
    Object.keys(data).some((k) => !["format", "actor", "anchor", "patches", "fork"].includes(k))
  )
    throw Error("Invalid format or actor");
  return decodePreferences(
    pane.actor,
    JSON.stringify({ revision: 1, anchor: data.anchor, patches: data.patches, fork: data.fork }),
  );
}
