/** An editable patch and two disposable practices; neither touches document history. */
import { at, change, defaults, patchFor, practice, replay, rule, type Part, type Settings, type Trace } from "./profile.js";
import { savePreferences } from "./preferences.js";
import { get, type Pane } from "./view.js";
import type { RollNote } from "./domain.js";

export function inspector(root: HTMLElement, first: Pane, selected: (pane: Pane) => RollNote | undefined,
  refresh: (pane: Pane) => void, signal: AbortSignal) {
  const field = (name: string) => get<HTMLInputElement | HTMLSelectElement>(root, `[name=${name}]`);
  const apply = get<HTMLButtonElement>(root, "[data-apply]");
  const restore = get<HTMLButtonElement>(root, "[data-restore]");
  let pane = first;
  let position = 9;
  const target = (note: RollNote) => at(note, pane.actor, field("part").value as Part, position);
  function settings(): Settings {
    return {
      action: field("action").value, scope: field("scope").value as Settings["scope"],
      grab: +field("grab").value, step: +field("step").value,
      threshold: +field("threshold").value, fine: +field("fine").value,
    };
  }
  function compare() {
    const note = selected(pane);
    apply.disabled = !note || ["grab", "threshold"].some(key => !field(key).checkValidity());
    if (!note || apply.disabled) return;
    const t = target(note);
    const next = change(pane.profile.profile, t, settings());
    const play = (profile: typeof next, part = t.part) => practice(profile, note, { ...t, part }, pane.scale, -12, pane.scale);
    get(root, "[data-before]").textContent = play(pane.profile);
    get(root, "[data-after]").textContent = play(next);
    const other = t.part === "body" ? "right" : "body";
    get(root, ".rr-example").textContent = `Other part · ${other}: ${play(next, other)}`;
    const binding = rule(patchFor(settings(), t));
    restore.disabled = !pane.patches.has(binding.id);
    get(root, ".rr-patch").textContent = JSON.stringify(binding, null, 2);
  }
  function show(view: Pane, part: Part, logical: number, focus = false) {
    if (view !== pane) field("scope").value = "object";
    pane = view;
    const notice = get(root, "[data-local]");
    notice.hidden = !pane.notice;
    notice.textContent = `${pane.actor} · ${pane.notice}`;
    position = logical;
    field("part").value = part;
    field("anchor").value = pane.anchor;
    const note = selected(pane);
    const aside = get(root, "aside");
    aside.hidden = !note;
    if (!note) return;
    const resolution = pane.profile.resolve(target(note));
    const b = resolution.winner?.behavior;
    field("action").value = b?.intent ?? "disabled";
    field("grab").value = String(b?.grabPx ?? defaults.grab);
    field("step").value = String(b?.step ?? defaults.step);
    field("fine").value = String(b?.fineScale ?? defaults.fine);
    field("threshold").value = String(b?.thresholdPx ?? defaults.threshold);
    get(root, ".rr-focus").textContent = `${pane.actor} · ${note.id} · ${part} @ ${logical.toFixed(2)} · profile ${resolution.revision}`;
    get(root, ".rr-why").textContent = resolution.contenders.filter(c => c.binding.part === part)
      .map(c => `${c.binding.scope.kind}: ${c.reason}`).join(" · ") + " · Alt bypasses snap";
    compare();
    if (focus) field("part").focus();
  }
  const reload = () => show(pane, field("part").value as Part, position);
  get(root, ".rr-form").addEventListener("input", e => {
    if (e.target === field("part")) reload();
    else compare();
  }, { signal });
  const history: { view: Pane; trace?: Trace }[] = [];
  const selection = get<HTMLSelectElement>(root, "[data-trace]");
  const run = get<HTMLButtonElement>(root, "[data-replay]");
  const results = get(root, "[data-results]");
  const observed = get(root, "[data-observed]");
  function selectTrace() {
    results.hidden = true;
    const trace = history[selection.selectedIndex]?.trace;
    run.disabled = !trace;
    if (!trace) {
      observed.textContent = "Recording exceeded 2,048 samples. No partial replay.";
      return;
    }
    const { base, revision } = trace.capture;
    const last = trace.samples.at(-1);
    observed.textContent = `Profile ${revision} · base ${base.head} · ${trace.samples.length} samples · ` +
      (trace.cancelled ?? `release at head ${last?.head} ${last?.modifiers?.filter(Boolean).join(" + ") ?? ""}`) +
      (trace.dropPitch === undefined ? "" : " · proposal only, no transfer");
  }
  function remember(view: Pane, trace?: Trace) {
    history.unshift({ view, trace });
    const label = trace ? `#${trace.capture.base.generation} · ${view.actor} · ${trace.note.id} · ${trace.capture.target.part} → ${trace.capture.binding.behavior.intent}` : "Over limit";
    selection.prepend(new Option(label));
    if (history.length > 8) { history.pop(); selection.lastElementChild?.remove(); }
    selection.disabled = false;
    selection.selectedIndex = 0;
    selectTrace();
  }
  selection.addEventListener("change", selectTrace, { signal });
  run.addEventListener("click", () => {
    const { view, trace } = history[selection.selectedIndex];
    if (!trace) return;
    get(root, "[data-captured]").textContent = replay(trace, trace.profile);
    get(root, "[data-current]").textContent = replay(trace, view.profile);
    results.hidden = false;
  }, { signal });
  function save() {
    savePreferences(pane);
    if (history[selection.selectedIndex]?.view === pane) results.hidden = true;
    refresh(pane);
    reload();
  }
  function edit(mode: "apply" | "inherit" | "restore") {
    const note = selected(pane);
    if (!note || (mode === "apply" && apply.disabled)) return;
    const options = settings();
    const patch = patchFor(mode === "apply" ? options : { ...defaults, scope: options.scope, action: "inherit" }, target(note));
    const id = rule(patch).id;
    if (mode === "restore") pane.patches.delete(id);
    else pane.patches.set(id, patch);
    if (mode === "apply") pane.anchor = field("anchor").value;
    save();
  }
  apply.addEventListener("click", () => edit("apply"), { signal });
  get(root, "[data-inherit]").addEventListener("click", () => edit("inherit"), { signal });
  restore.addEventListener("click", () => edit("restore"), { signal });
  get(root, "[data-reset]").addEventListener("click", () => {
    pane.patches.clear();
    pane.anchor = "Pointer";
    save();
  }, { signal });
  return { show, reload, remember };
}
