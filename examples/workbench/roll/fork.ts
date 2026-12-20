/** Finite reviewed data only: no provider code, network, or project state. */
import { rule, type Actor, type LocalPatch } from "./profile.js";

export type Fork = { version: 1 | 2; conflicts: string[] };
export const presetId = "loop.roll.gentle-drag";
export function preset(version: 1 | 2): LocalPatch[] {
  // Pin every setting. Changes to tomorrow's editor defaults must not
  // silently change the meaning of an already imported version.
  return [
    {
      action: "move",
      grab: 8,
      step: 1,
      fine: 0.1,
      scope: "editor",
      key: "roll",
      part: "body",
      threshold: version === 1 ? 4 : 7,
    },
  ];
}
export function forkLayers(fork: Fork | undefined, patches: Map<string, LocalPatch>) {
  return [...(fork ? preset(fork.version) : []), ...patches.values()];
}
export function refreshFork(fork: Fork, patches: Map<string, LocalPatch>): Fork {
  if (fork.version === 2) return fork;
  const changed = preset(2)
    .filter((next) => {
      const old = preset(1).find((p) => rule(p).id === rule(next).id);
      return JSON.stringify(old) !== JSON.stringify(next) && patches.has(rule(next).id);
    })
    .map((p) => rule(p).id);
  return { version: 2, conflicts: [...new Set([...fork.conflicts, ...changed])] };
}
export function validateFork(value: unknown): Fork | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid fork");
  const f = value as Fork;
  if (
    Object.keys(f).sort().join(",") !== "conflicts,version" ||
    (f.version !== 1 && f.version !== 2) ||
    !Array.isArray(f.conflicts) ||
    f.conflicts.length > 1 ||
    f.conflicts.some((id) => id !== rule(preset(2)[0]).id) ||
    (f.version === 1 && f.conflicts.length)
  )
    throw Error("Invalid fork");
  return { version: f.version, conflicts: [...f.conflicts] };
}
/** Exact deterministic grammar, no model and no live change. */
export function proposal(text: string): number | undefined {
  const match = /^set drag threshold to ([1-9]|1[0-9]|2[0-4]) pixels$/i.exec(text.trim());
  return match ? Number(match[1]) : undefined;
}
export const transferFormat = "loop.roll.personal-profile.v1";
export type Transfer = { format: string; actor: Actor; anchor: string; patches: LocalPatch[]; fork?: Fork };
