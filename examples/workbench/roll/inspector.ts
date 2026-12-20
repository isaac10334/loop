/** An editable patch and two disposable practices; neither touches document history. */
import { at, change, defaults, patchFor, practice, replay, rule, type Part, type Settings, type Trace } from "./profile.js";
import { fits, savePreferences } from "./preferences.js";
import { presetId, proposal, refreshFork } from "./fork.js";
import { exportControls, importControls } from "./transfer.js";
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
    if (!note || apply.disabled) {
      get(root, "[data-after]").textContent = "Choose a valid grab width and threshold.";
      get(root, ".rr-patch").textContent = "";
      return;
    }
    const t = target(note);
    const next = change(pane.profile.profile, t, settings());
    const play = (profile: typeof next, part = t.part) => practice(profile, note, { ...t, part }, pane.scale, -12, pane.scale);
    const compareDrag = (profile: typeof next) => {
      const winner = profile.resolve(t).winner;
      const short = practice(profile, note, t, 5, 0, pane.scale);
      return `${play(profile)} · 5 px: ${short}${winner ? ` · threshold ${winner.behavior.thresholdPx ?? 0} px` : ''}`;
    }
    get(root, "[data-before]").textContent = compareDrag(pane.profile);
    get(root, "[data-after]").textContent = compareDrag(next);
    const other = t.part === "body" ? "right" : "body";
    const binding = rule(patchFor(settings(), t));
    const proposed = next.resolve(t);
    const masked = proposed.winner && proposed.winner.id !== binding.id && binding.behavior !== 'inherit';
    get(root, ".rr-example").textContent = `${masked ? `Still using ${proposed.winner?.id} here. ` : ''}Other part · ${other}: ${play(next, other)}`;
    restore.disabled = !pane.patches.has(binding.id);
    get(root, ".rr-patch").textContent = JSON.stringify(binding, null, 2);
  }
  function show(view: Pane, part: Part, logical: number, focus = false) {
    if (view !== pane) {
      field("scope").value = "object";
      get<HTMLTextAreaElement>(root, "[data-profile-json]").value = "";
      get<HTMLInputElement>(root, "[data-proposal]").value = "";
      get(root, "[data-proposal-status]").textContent = "";
      pane = view;
      renderHistory();
    }
    get(root, "[data-fork-status]").textContent = pane.fork
      ? `${pane.actor} · ${presetId} v${pane.fork.version} · local fork · ${pane.patches.size} override${pane.patches.size === 1 ? '' : 's'}` : `${pane.actor} · no imported preset`;
    get(root, "[data-conflict]").hidden = !pane.fork?.conflicts.length;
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
    const t = target(note);
    const resolution = pane.profile.resolve(t);
    // Seed a broader draft from that scope, never from the narrower rule
    // currently winning on the selected note. A threshold edit must not
    // promote a lane's velocity action to every note in the editor.
    const id = rule(patchFor(settings(), t)).id;
    const scopes = ['object', 'region', 'pane', 'editor', 'preset', 'default'];
    const draft = resolution.contenders.find(({ binding }) => binding.id === id && binding.behavior !== 'inherit')
      ?? resolution.contenders.find(({ binding, reason }) => binding.part === part &&
        scopes.indexOf(binding.scope.kind) >= scopes.indexOf(field('scope').value) &&
        !['scope', 'inherit', 'part', 'owner'].includes(reason));
    const behavior = draft?.binding.behavior;
    const b = typeof behavior === 'object' ? behavior : undefined;
    field("action").value = b?.intent ?? "disabled";
    field("grab").value = String(b?.grabPx ?? defaults.grab);
    field("step").value = String(b?.step ?? defaults.step);
    field("fine").value = String(b?.fineScale ?? defaults.fine);
    field("threshold").value = String(b?.thresholdPx ?? defaults.threshold);
    get(root, ".rr-focus").textContent = `${pane.actor} · ${note.id} · ${part} @ ${logical.toFixed(2)} · profile ${resolution.revision}`;
    get(root, ".rr-why").textContent = resolution.contenders.filter(c => c.binding.part === part)
      .map(({ binding, reason }) => {
        const rule = binding.behavior;
        const details = typeof rule === 'string' ? rule : `${rule.intent} at ${rule.thresholdPx} px`;
        return `${binding.scope.kind}: ${details} (${reason})`;
      }).join(" · ") + (b?.bypassModifier ? " · Alt bypasses snap" : "");
    compare();
    if (focus) field("part").focus();
  }
  const reload = () => show(pane, field("part").value as Part, position);
  root.addEventListener("keydown", e => {
    if (e.key !== "Escape" || e.isComposing || !(e.target instanceof Element) || !e.target.closest("aside")) return;
    get<HTMLInputElement>(root, "[data-proposal]").value = "";
    get(root, "[data-proposal-status]").textContent = "Draft discarded.";
    reload(); // Leave Escape unconsumed for the host's gesture cancellation.
  }, { signal });
  get(root, ".rr-form").addEventListener("input", e => {
    if (e.target === field("part") || e.target === field("scope")) reload();
    else compare();
  }, { signal });
  const recordings = new Map<Pane, { label: string; trace?: Trace }[]>();
  const recorded = () => recordings.get(pane) ?? [];
  const selection = get<HTMLSelectElement>(root, "[data-trace]");
  const run = get<HTMLButtonElement>(root, "[data-replay]");
  const results = get(root, "[data-results]");
  const observed = get(root, "[data-observed]");
  function selectTrace() {
    results.hidden = true;
    get(root, "[data-captured]").textContent = get(root, "[data-current]").textContent = "";
    const row = recorded()[selection.selectedIndex];
    const trace = row?.trace;
    run.disabled = !trace;
    if (!trace) {
      observed.textContent = row ? "Recording exceeded 2,048 samples. No partial replay." : "Drag a note or dial to capture a gesture.";
      return;
    }
    const { base, revision } = trace.capture;
    const last = trace.samples.at(-1);
    observed.textContent = `Profile ${revision} · base ${base.head} · ${trace.samples.length} samples · ` +
      (trace.cancelled ?? `release at head ${last?.head} ${last?.modifiers?.filter(Boolean).join(" + ") ?? ""}`) +
      (trace.dropPitch === undefined ? "" : " · proposal only, no transfer");
  }
  function renderHistory() {
    selection.replaceChildren(...recorded().map(({ label }) => new Option(label)));
    selection.disabled = !selection.length;
    selection.selectedIndex = selection.length ? 0 : -1;
    selectTrace();
  }
  function remember(view: Pane, trace?: Trace) {
    const label = trace ? `#${trace.capture.base.generation} · ${view.actor} · ${trace.note.id} · ${trace.capture.target.part} → ${trace.capture.binding.behavior.intent}` : "Over limit";
    const rows = recordings.get(view) ?? [];
    rows.unshift({ label, trace });
    if (rows.length > 8) rows.pop();
    recordings.set(view, rows);
    if (view === pane) renderHistory();
  }
  selection.addEventListener("change", selectTrace, { signal });
  run.addEventListener("click", () => {
    const trace = recorded()[selection.selectedIndex]?.trace;
    if (!trace) return;
    get(root, "[data-captured]").textContent = replay(trace, trace.profile);
    get(root, "[data-current]").textContent = replay(trace, pane.profile);
    results.hidden = false;
  }, { signal });
  // Host-owned bounded snapshots; never part of document history or exported data.
  const undo = new Map<Pane, string[]>();
  function checkpoint() {
    const entries = undo.get(pane) ?? [];
    entries.push(exportControls(pane));
    if (entries.length > 20) entries.shift();
    undo.set(pane, entries);
  }
  function install(raw: string) {
    const next = importControls(pane, raw);
    pane.patches = next.patches;
    pane.anchor = next.anchor;
    pane.fork = next.fork;
  }
  function save() {
    savePreferences(pane);
    results.hidden = true;
    refresh(pane);
    reload();
  }
  function edit(mode: "apply" | "inherit" | "restore") {
    const note = selected(pane);
    if (!note || (mode === "apply" && apply.disabled)) return;
    const options = settings();
    const patch = patchFor(mode === "apply" ? options : { ...defaults, scope: options.scope, action: "inherit" }, target(note));
    const id = rule(patch).id;
    if (mode !== "restore" && (patch.key.length > 128 || !fits(new Map(pane.patches).set(id, patch)))) {
      pane.notice = "Personal controls limit reached; restore a rule first."; reload(); return;
    }
    checkpoint();
    if (mode === "restore" && pane.fork) pane.fork.conflicts = pane.fork.conflicts.filter(key => key !== id);
    if (mode === "restore") pane.patches.delete(id);
    else pane.patches.set(id, patch);
    if (mode === "apply") pane.anchor = field("anchor").value;
    save();
  }
  apply.addEventListener("click", () => edit("apply"), { signal });
  get(root, "[data-inherit]").addEventListener("click", () => edit("inherit"), { signal });
  restore.addEventListener("click", () => edit("restore"), { signal });
  get(root, "[data-reset]").addEventListener("click", () => {
    checkpoint();
    pane.patches.clear();
    pane.fork = undefined;
    pane.anchor = "Pointer";
    save();
  }, { signal });
  get(root, "[data-preset]").addEventListener("click", () => {
    if (pane.fork) { pane.notice = "A fork already exists; reset or import explicitly first."; reload(); return; }
    checkpoint(); pane.fork = { version: 1, conflicts: [] }; save();
  }, { signal });
  get(root, "[data-upstream]").addEventListener("click", () => {
    if (!pane.fork || pane.fork.version === 2) { pane.notice = "Import v1 first; v2 is the latest reviewed version."; reload(); return; }
    checkpoint(); pane.fork = refreshFork(pane.fork, pane.patches); save();
  }, { signal });
  for (const [selector, take] of [["[data-keep]", false], ["[data-take]", true]] as const) {
    get(root, selector).addEventListener("click", () => {
      if (!pane.fork?.conflicts.length) return;
      checkpoint();
      if (take) for (const id of pane.fork.conflicts) pane.patches.delete(id);
      pane.fork.conflicts = []; save();
    }, { signal });
  }
  get(root, "[data-profile-undo]").addEventListener("click", () => {
    const entries = undo.get(pane);
    const snapshot = entries?.at(-1);
    if (!snapshot) { pane.notice = "Nothing to undo for this profile."; reload(); return; }
    try { install(snapshot); }
    catch { pane.notice = "Could not restore this version. Current controls retained."; reload(); return; }
    entries!.pop(); save();
  }, { signal });
  const text = get<HTMLTextAreaElement>(root, "[data-profile-json]");
  get(root, "[data-export]").addEventListener("click", () => { text.value = exportControls(pane); }, { signal });
  get(root, "[data-import]").addEventListener("click", () => {
    try { importControls(pane, text.value); checkpoint(); install(text.value); save(); }
    catch { pane.notice = "Invalid personal controls import; nothing changed."; reload(); }
  }, { signal });
  get(root, "[data-propose]").addEventListener("click", () => {
    const value = proposal(get<HTMLInputElement>(root, "[data-proposal]").value);
    const status = get(root, "[data-proposal-status]");
    if (value === undefined) { status.textContent = "Not recognized. Use the documented grammar."; return; }
    field("threshold").value = String(value); compare();
    status.textContent = "Proposal in inspector only. Review practice, then Apply locally.";
  }, { signal });
  return { show, reload, remember };
}
