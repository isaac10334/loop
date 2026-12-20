/** Static, trusted controls. Document data is assigned using textContent and element properties. */
import { labels, pitches, end, type RollNote } from "./domain.js";
import type { Actor } from "./profile.js";
import type { NoteIndex } from "./notes.js";
import { loadPreferences } from "./preferences.js";

export function get<T extends HTMLElement = HTMLElement>(root: HTMLElement, selector: string) {
  const element = root.querySelector<T>(selector);
  if (!element) throw Error(`Missing roll control: ${selector}`);
  return element;
}

export const markup = `
  <header class="rr-head">
    <h2>Phrase editor</h2><span class="rr-headno"></span>
    <button data-play>Play</button>
    <label><input type="checkbox" data-hear> Audition</label>
    <button data-copy hidden>Confirm copy</button>
    <span class="rr-status" role="status">Select a note or draw in an empty cell.</span>
  </header>
  <div class="rr-layout">
    <div class="rr-panes"></div>
    <aside aria-label="Personal controls">
      <h3>Configure here</h3>
      <div class="rr-focus"></div>
      <div class="rr-form">
        <label>Part<select name="part"><option value="body">Body</option><option value="right">Right edge</option><option value="left">Left edge</option><option value="dial">Velocity dial</option></select></label>
        <label>Scope<select name="scope"><option value="object">This note</option><option value="region">Lane [9, 13)</option><option value="pane">This pane</option><option value="editor">All rolls</option></select></label>
        <label>Drag<select name="action"><option value="move">Move</option><option value="resize">Resize</option><option value="trim">Trim left</option><option value="velocity">Velocity</option><option value="disabled">Disabled</option><option value="inherit">Inherit</option></select></label>
        <label>Grab · px<input name="grab" type="number" min="1" max="32" required></label>
        <label>Threshold · px<input name="threshold" type="number" min="1" max="24" required></label>
        <label>Snap<select name="step"><option>1</option><option>0.5</option><option>0.25</option></select></label>
        <label>Shift precision<select name="fine"><option>0.1</option><option>0.25</option><option>0.5</option></select></label>
        <label>Zoom around<select name="anchor"><option>Pointer</option><option>Center</option></select></label>
      </div>
      <p class="rr-why"></p>
      <h4>Practice · right one step and up 12 px, or right 5 px</h4>
      <div class="rr-compare"><div>Current<output data-before></output></div><div>Proposed<output data-after></output></div></div>
      <div class="rr-example"></div>
      <div class="rr-tools"><button data-apply>Apply locally</button><button data-inherit>Inherit</button>
        <button data-restore title="Remove only the patch for this part and scope">Restore rule</button><button data-reset>Reset view</button></div>
      <output data-local role="status" hidden></output>
      <details><summary>Fork a personal preset</summary>
        <p>Gentle drag · loop.roll.gentle-drag. Set the body threshold to 4 px (v1) or refresh to 7 px (v2). Local data only. More specific rules still win.</p>
        <div class="rr-tools"><button data-preset>Import v1 &amp; fork</button><button data-upstream>Refresh to v2</button><button data-profile-undo>Undo profile change</button></div>
        <output data-fork-status role="status"></output>
        <div data-conflict hidden><p>Upstream and your local editor/body rule changed. Your override remains active.</p><button data-keep>Keep local</button><button data-take>Reset to upstream</button></div>
        <label>Offline personal controls JSON<textarea data-profile-json rows="5" maxlength="65536" aria-label="Personal controls JSON"></textarea></label>
        <div class="rr-tools"><button data-export>Export to text</button><button data-import>Import text</button></div>
      </details>
      <details><summary>Typed proposal</summary><p>Grammar (case-insensitive): set drag threshold to N pixels, where N is an integer 1–24. It edits the selected inspector rule only; review practice and Apply locally.</p>
        <label>Proposal <input data-proposal maxlength="80" placeholder="set drag threshold to 7 pixels"></label><button data-propose>Preview proposal</button><output data-proposal-status role="status"></output>
      </details>
      <details><summary>Profile patch</summary><pre class="rr-patch"></pre></details>
      <details class="rr-history"><summary>Gesture history</summary>
        <div class="rr-tools"><select data-trace aria-label="Captured gesture" disabled></select><button data-replay disabled>Replay in scratch</button></div>
        <output data-observed>Drag a note or dial to capture a gesture.</output>
        <div data-results class="rr-compare" hidden>
          <div>Captured<output data-captured></output></div><div>Current<output data-current></output></div>
        </div>
        <ol class="rr-log"></ol>
      </details>
    </aside>
  </div>
  <details class="rr-help"><summary>Editing &amp; shortcuts</summary>
    <p>Click an empty cell to draw. Drag the background to pan. Wheel to scroll, Ctrl + wheel to zoom.
    Drag a note to edit, hold Alt to bypass snapping or Shift for precision. Escape cancels.
    Drag across panes to offer a transfer; mismatches require an explicit copy.</p>
    <p>On a focused note: ← → move, Shift + ← → resize, ↑ ↓ transpose, Alt + ↑ ↓ adjust velocity, Delete removes.
    Enter, F2, a tap or right-click inspects. During a drag, R requests a velocity edit from the other user.</p>
  </details>`;

export function makePane(actor: Actor) {
  const el = document.createElement("section");
  el.dataset.user = actor;
  el.setAttribute("aria-label", `Editor ${actor}`);
  el.innerHTML = `
    <div class="rr-tools">
      <strong>${actor}</strong><span class="rr-title"></span>
      <button data-undo>Undo</button><button data-out aria-label="Zoom out">−</button><button data-in aria-label="Zoom in">+</button>
      <label>Transfer <select data-transfer><option>Copy</option><option>Move</option></select></label>
    </div>
    <div class="rr-score">
      <div class="rr-keys" aria-hidden="true">${labels.map(label => `<span>${label}</span>`).join("")}</div>
      <div class="rr-scroll" tabindex="0" aria-label="Phrase grid ${actor}">
        <div class="rr-grid">
          <div class="rr-ruler" aria-hidden="true">${Array.from({ length: end - 1 }, (_, i) => `<span>${i + 1}</span>`).join("")}</div>
          <div class="rr-zone" hidden></div>
          <div class="rr-ghost" hidden></div><div class="rr-playhead" hidden></div>
        </div>
      </div>
    </div>
    <div class="rr-tools rr-actions">
      <button data-dial role="slider" aria-valuemin="1" aria-valuemax="127" aria-label="Velocity ${actor}"></button>
      <button data-add>Add</button><button data-duplicate>Duplicate</button><button data-delete>Delete</button>
      <button data-send>Send to ${actor === "A" ? "B" : "A"}</button>
      <button data-inspect>Inspect</button>
    </div>`;
  const transfer = get<HTMLSelectElement>(el, "[data-transfer]");
  if (actor === "B") transfer.value = "Move";
  return {
    actor, el, transfer, ...loadPreferences(actor), scale: 44, selected: "n2",
    grid: get(el, ".rr-grid"), scroll: get(el, ".rr-scroll"), ghost: get(el, ".rr-ghost"),
    dial: get<HTMLButtonElement>(el, "[data-dial]"), playhead: get(el, ".rr-playhead"),
    notes: new Map<string, { button: HTMLButtonElement; note: RollNote }>(),
  };
}
export type Pane = ReturnType<typeof makePane>;
export const row = 26;
export const ruler = 22;

export function describe(note: RollNote) {
  return `${labels[pitches.indexOf(note.pitch)]} · ${note.start} + ${note.length} · v${note.velocity}`;
}

export function place(element: HTMLElement, note: RollNote) {
  element.style.left = `calc(var(--unit) * ${note.start - 1})`;
  element.style.width = `calc(var(--unit) * ${note.length})`;
  element.style.top = `${ruler + pitches.indexOf(note.pitch) * row + 2}px`;
  element.textContent = note.length >= 1 ? String(note.velocity) : "";
}

export function render(pane: Pane, notes: NoteIndex) {
  const { grid, dial } = pane;
  grid.style.setProperty("--unit", `${pane.scale}px`);
  const selected = notes.find(pane.selected) ?? notes.first;
  if (selected) pane.selected = selected.id;
  const zone = get(grid, ".rr-zone");
  const region = pane.profile.profile.bindings.find(b => b.scope.kind === "region" && b.behavior !== "inherit");
  zone.hidden = region?.scope.kind !== "region";
  if (region?.scope.kind === "region") zone.style.top = `${ruler + pitches.indexOf(Number(region.scope.lane)) * row}px`;
  get(pane.el, ".rr-title").textContent = selected ? describe(selected) : "Empty phrase";
  dial.disabled = !selected;
  dial.setAttribute("aria-valuenow", String(selected?.velocity ?? 1));
  dial.textContent = `◉ ${selected?.velocity ?? "–"}`;
}

/** Scrolling must not detach a captured or keyboard-focused note, even across panes. */
export function renderWindow(pane: Pane, notes: NoteIndex, captured?: HTMLElement) {
  const { scroll, grid, scale } = pane;
  const left = 1 + scroll.scrollLeft / scale;
  const live = notes.visible(left, left + scroll.clientWidth / scale);
  for (const [id, { button }] of pane.notes) {
    if (live.has(id)) continue;
    const note = notes.find(id);
    if (note && (button === captured || button === document.activeElement)) live.set(id, note);
    else { button.remove(); pane.notes.delete(id); }
  }
  for (const note of live.values()) {
    const old = pane.notes.get(note.id);
    const button = old?.button ?? document.createElement("button");
    if (!old) {
      button.dataset.note = note.id;
      grid.append(button);
    }
    if (note !== old?.note) {
      pane.notes.set(note.id, { button, note });
      place(button, note);
      button.setAttribute("aria-label", describe(note));
      button.title = `${describe(note)} · Inspect with F2`;
    }
    const pressed = String(note.id === pane.selected);
    if (button.getAttribute("aria-pressed") !== pressed) button.setAttribute("aria-pressed", pressed);
  }
}
