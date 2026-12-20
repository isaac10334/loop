/** Two personal editing views over one shared phrase. The host owns document persistence and grants. */
import { beginInteraction, type InteractionCancelReason, type InteractionGesture } from "@loop-kit/ui";
import { createDocument, type LocalDocument } from "../document.js";
import {
  applyRoll, clamp, editNote, end, initialRoll, interpret, pitches,
  type RollCommand, type RollDocument, type RollNote,
} from "./domain.js";
import { at, baseValue, hit, type Part, type Trace } from "./profile.js";
import { describe, get, makePane, markup, place, render, renderWindow, row, ruler, type Pane } from "./view.js";
import { indexNotes } from "./notes.js";
import { inspector } from "./inspector.js";
import { sound } from "./sound.js";
import "./roll.css";

type Drag = {
  pane: Pane; node: HTMLElement; note: RollNote; gesture: InteractionGesture;
  offer: string; event: PointerEvent; generation: number; trace?: Trace;
};

export function mountRoll(root: HTMLElement, options: { document?: LocalDocument<RollDocument, RollCommand> } = {}) {
  const doc = options.document ?? createDocument(initialRoll(), applyRoll);
  const controls = new AbortController();
  const { signal } = controls;
  const shell = document.createElement("div");
  shell.className = "rr";
  shell.innerHTML = markup;
  const panes = [makePane("A"), makePane("B")];
  for (const pane of panes) get(shell, ".rr-panes").append(pane.el);
  root.append(shell);
  const other = (pane: Pane) => panes[pane === panes[0] ? 1 : 0];
  let notes = indexNotes(doc.state.notes);
  const find = (id: string) => notes.find(id);
  const selected = (pane: Pane) => find(pane.selected);
  const project = (pane: Pane) => renderWindow(pane, notes, drag?.pane === pane ? drag.node : undefined);
  const refresh = (pane: Pane) => { render(pane, notes); project(pane); };
  const inspect = inspector(shell, panes[0], selected, refresh, signal);
  const status = get(shell, ".rr-status");
  const log = get(shell, ".rr-log");
  const confirm = get(shell, "[data-copy]");
  const hear = get<HTMLInputElement>(shell, "[data-hear]");
  const play = get(shell, "[data-play]");
  const audio = sound(step => notes.starting(step), step => {
    play.textContent = step === null ? "Play" : "Stop";
    for (const pane of panes) {
      pane.playhead.hidden = step === null;
      if (step !== null) pane.playhead.style.transform = `translateX(${(step - 1) * pane.scale}px)`;
    }
  });
  play.addEventListener("click", audio.toggle, { signal });
  hear.addEventListener("change", () => { if (!hear.checked) audio.quiet(); }, { signal });
  let drag: Drag | undefined;
  let frame = 0;
  let generation = 0;
  let pending: { pane: Pane; note: RollNote; head: number } | undefined;
  let pan: { pane: Pane; x: number; y: number; pointer: number; offset: number; moved: boolean } | undefined;

  function report(message: string) {
    status.textContent = message;
    const item = document.createElement("li");
    item.textContent = message;
    log.prepend(item);
    if (log.childElementCount > 16) log.lastElementChild?.remove();
  }
  function update() {
    get(shell, ".rr-headno").textContent = `Head ${doc.head}`;
    panes.forEach(refresh);
  }
  update();
  inspect.show(panes[0], "body", selected(panes[0])?.start ?? 1);
  const resize = new ResizeObserver(() => panes.forEach(project));
  for (const pane of panes) {
    resize.observe(pane.scroll);
    pane.scroll.addEventListener("scroll", () => project(pane), { signal });
  }
  const unsubscribe = doc.subscribe(fact => {
    notes = indexNotes(doc.state.notes);
    if (drag && !find(drag.note.id)) cancel("removed");
    update();
    inspect.reload();
    report(`${fact.actor} · ${fact.undoOf ? `undo #${fact.undoOf}` : fact.command.type} accepted · head ${fact.head}`);
  });

  function submit(pane: Pane, cmd: RollCommand | undefined | "undo", head = doc.head) {
    if (!cmd) return report("No change");
    const request = cmd === "undo" ? doc.undo(pane.actor, head) : doc.submit(pane.actor, cmd, head);
    void request.catch(error => {
      if (!signal.aborted) report(`${pane.actor} · ${error.message} · base ${head}, head ${doc.head} · ${JSON.stringify(cmd)}`);
    });
  }
  function add(pane: Pane, note: Omit<RollNote, "id">, head = doc.head) {
    submit(pane, { type: "add", note: { ...note, id: `${pane.actor}-${head + 1}` } }, head);
  }
  function transfer(pane: Pane, source: RollNote, note: RollNote, offer: string, head: number) {
    const dest = other(pane);
    if (head !== doc.head) return report(`Stale drop ${head} → ${doc.head} · ${describe(note)}`);
    if (offer !== dest.transfer.value || offer !== pane.transfer.value) {
      pending = { pane, note, head };
      confirm.hidden = false;
      return report(`${offer} offered, ${dest.transfer.value} requested · copy only with confirmation`);
    }
    if (offer === "Copy") add(pane, note, head);
    else submit(pane, editNote(source, note), head);
  }
  function dismiss() { pending = undefined; confirm.hidden = true; }
  confirm.addEventListener("click", () => {
    if (pending) add(pending.pane, pending.note, pending.head);
    dismiss();
  }, { signal });

  function logical(pane: Pane, x: number) {
    return 1 + (x - pane.grid.getBoundingClientRect().left) / pane.scale;
  }
  function pitchAt(pane: Pane, y: number) {
    return pitches[clamp(Math.floor((y - pane.grid.getBoundingClientRect().top - ruler) / row), 0, pitches.length - 1)];
  }
  function zoom(pane: Pane, ratio: number, x?: number) {
    const bounds = pane.scroll.getBoundingClientRect();
    const offset = x !== undefined && pane.anchor === "Pointer" ? x - bounds.left : bounds.width / 2;
    const units = (pane.scroll.scrollLeft + offset) / pane.scale;
    pane.scale = clamp(Math.round(pane.scale * ratio), 24, 100);
    pane.grid.style.setProperty("--unit", `${pane.scale}px`);
    pane.scroll.scrollLeft = units * pane.scale - offset;
    project(pane);
    if (drag?.pane === pane) sample(drag.event, "move");
  }
  // A removed capture target can lose capture outside the shell, with no further samples.
  const targetWatch = new MutationObserver(() => {
    if (drag && !sameTarget(drag)) cancel("replaced");
  });
  function sameTarget({ node, note, pane }: Drag) {
    return node.isConnected && pane.el.contains(node) && (node === pane.dial || node.dataset.note === note.id);
  }
  function cleanup() {
    targetWatch.disconnect();
    cancelAnimationFrame(frame);
    const active = drag;
    drag = undefined;
    if (active && active.node.hasPointerCapture(active.event.pointerId)) active.node.releasePointerCapture(active.event.pointerId);
    const bg = pan;
    pan = undefined;
    if (bg?.pane.grid.hasPointerCapture(bg.pointer)) bg.pane.grid.releasePointerCapture(bg.pointer);
    for (const pane of panes) pane.ghost.hidden = true;
    audio.quiet();
  }
  function cancel(reason: InteractionCancelReason) {
    if (!drag && !pan) return;
    if (drag) {
      drag.gesture.cancel(reason);
      if (drag.trace) drag.trace.cancelled = reason;
      inspect.remember(drag.pane, drag.trace);
    }
    cleanup();
    report(`Cancelled · ${reason}`);
  }
  function start(pane: Pane, node: HTMLElement, note: RollNote, e: PointerEvent) {
    const dial = node === pane.dial;
    const position = dial ? note.start : logical(pane, e.clientX);
    const choice = dial ? pane.profile.resolve(at(note, pane.actor, "dial", position))
      : hit(pane.profile, pane.actor, note, position, pane.scale);
    pane.selected = note.id;
    refresh(pane);
    inspect.show(pane, choice.target.part as Part, position);
    if (choice.status !== "resolved") return report(`${pane.actor} · ${choice.status}`);
    const { intent } = choice.winner.behavior;
    const gesture = beginInteraction(choice, {
      head: doc.head, generation: ++generation, pointerId: e.pointerId, x: e.clientX, y: e.clientY,
      logical: position, value: baseValue(note, intent),
    });
    node.setPointerCapture(e.pointerId);
    targetWatch.observe(node.parentElement!, { childList: true });
    targetWatch.observe(node, { attributeFilter: ["data-note"] });
    const trace: Trace = { note: { ...note }, actor: pane.actor, scale: pane.scale, profile: pane.profile,
      capture: gesture.capture, samples: [] };
    drag = { pane, node, gesture, note, offer: pane.transfer.value, event: e, generation, trace };
    if (hear.checked) audio.preview(note);
    report(`${pane.actor} · ${choice.target.part} → ${intent} · ${choice.winner.id} · base ${doc.head}`);
  }
  function sample(e: PointerEvent, phase: "move" | "release") {
    const active = drag;
    if (!active || e.pointerId !== active.event.pointerId) return;
    active.event = e;
    const { gesture, note, pane, node } = active;
    if (!sameTarget(active)) return cancel("replaced");
    const dest = other(pane);
    const bounds = dest.scroll.getBoundingClientRect();
    const over = node !== pane.dial && e.clientX >= bounds.left && e.clientX < bounds.right &&
      e.clientY >= bounds.top && e.clientY < bounds.bottom;
    const view = over ? dest : pane;
    const point = { phase, generation: active.generation, pointerId: e.pointerId,
      head: doc.head, x: e.clientX, y: e.clientY, logical: logical(view, e.clientX),
      modifiers: [e.altKey ? "Alt" : "", e.shiftKey ? "Shift" : ""],
    };
    const result = gesture.sample(point);
    // Never replay a truncated gesture as if it had a complete threshold/release sequence.
    if (active.trace && active.trace.samples.length >= 2048) active.trace = undefined;
    active.trace?.samples.push(point);
    if (phase === "release" || result.phase === "cancelled") {
      if (active.trace && over) active.trace.dropPitch = pitchAt(dest, e.clientY);
      inspect.remember(pane, active.trace);
    }
    if (result.phase === "pending" || result.phase === "ignored") return;
    if (result.phase === "cancelled") {
      cleanup();
      if (result.reason !== "threshold") report(`Cancelled · ${result.reason}`);
      return;
    }
    const intent = result.capture.binding.behavior.intent;
    const draft = interpret(note, intent, result.value);
    if (over) draft.pitch = pitchAt(dest, e.clientY);
    const head = Number(result.capture.base.head);
    if (result.phase === "preview") {
      // Finish layout reads before painting. Preserve every sample, but not redundant snapped paints.
      const rect = over ? bounds : view.scroll.getBoundingClientRect();
      const message = `${over ? `${active.offer} → ${dest.actor}` : intent} · ${describe(draft)} · base ${head}`;
      if (view.ghost.hidden || status.textContent !== message) {
        other(view).ghost.hidden = true;
        place(view.ghost, draft);
        view.ghost.hidden = false;
        status.textContent = message;
      }
      if (hear.checked) audio.preview(draft);
      cancelAnimationFrame(frame);
      const delta = e.clientX < rect.left + 18 ? -6 : e.clientX > rect.right - 18 ? 6 : 0;
      if (node !== pane.dial && delta) frame = requestAnimationFrame(() => {
        const old = view.scroll.scrollLeft;
        view.scroll.scrollLeft += delta;
        if (old !== view.scroll.scrollLeft) sample(e, "move");
      });
      return;
    }
    cleanup();
    if (result.phase === "stale") {
      const current = find(note.id);
      return report(`Stale ${note.id} · base ${head} draft ${describe(draft)} · head ${doc.head} ${current ? describe(current) : "removed"}`);
    }
    if (over) transfer(pane, note, draft, active.offer, head);
    else submit(pane, editNote(note, draft), head);
  }

  for (const pane of panes) {
    const on = (key: string, action: () => void) => get(pane.el, `[data-${key}]`).addEventListener("click", action, { signal });
    on("undo", () => submit(pane, "undo"));
    on("in", () => zoom(pane, 1.25));
    on("out", () => zoom(pane, 0.8));
    on("add", () => add(pane, { pitch: 60, start: 1, length: 1, velocity: 90 }));
    on("delete", () => { const note = selected(pane); if (note) submit(pane, { type: "remove", note }); });
    on("duplicate", () => {
      const note = selected(pane);
      if (note) add(pane, { ...note, start: clamp(note.start + note.length, 1, end - note.length) });
    });
    on("send", () => {
      const note = selected(pane);
      if (note) transfer(pane, note, { ...note, start: clamp(note.start + 1, 1, end - note.length) }, pane.transfer.value, doc.head);
    });
    on("inspect", () => { const note = selected(pane); if (note) inspect.show(pane, "body", note.start, true); });
    pane.scroll.addEventListener("wheel", e => {
      if (e.ctrlKey) { e.preventDefault(); zoom(pane, e.deltaY < 0 ? 1.25 : 0.8, e.clientX); }
      else if (e.deltaY && !e.deltaX) {
        const old = pane.scroll.scrollLeft;
        pane.scroll.scrollLeft += e.deltaY;
        if (pane.scroll.scrollLeft !== old) e.preventDefault();
      }
    }, { signal, passive: false });
    pane.el.addEventListener("contextmenu", e => {
      const node = (e.target as HTMLElement).closest<HTMLElement>("[data-note]");
      if (!node) return;
      e.preventDefault();
      const note = find(node.dataset.note!);
      if (!note) return;
      pane.selected = note.id;
      refresh(pane);
      const pos = e.clientX ? logical(pane, e.clientX) : note.start + note.length / 2;
      inspect.show(pane, hit(pane.profile, pane.actor, note, pos, pane.scale).target.part as Part, pos, true);
    }, { signal });
    pane.el.addEventListener("pointerdown", e => {
      if (e.button !== 0 || drag || pan) return;
      const node = e.target as HTMLElement;
      const note = node === pane.dial ? selected(pane) : node.dataset.note && find(node.dataset.note);
      if (note) {
        dismiss();
        node.focus({ preventScroll: true });
        start(pane, node, note, e);
      } else if (node === pane.grid) {
        pane.grid.setPointerCapture(e.pointerId);
        pan = { pane, x: e.clientX, y: e.clientY, pointer: e.pointerId, offset: pane.scroll.scrollLeft, moved: false };
      }
    }, { signal });
    pane.el.addEventListener("keydown", e => {
      const node = e.target as HTMLElement;
      const dial = node === pane.dial;
      if (e.isComposing || e.metaKey || e.ctrlKey || (!node.dataset.note && !dial)) return;
      const note = dial ? selected(pane) : find(node.dataset.note!);
      if (!note) return;
      const direction = e.key === "ArrowUp" || e.key === "ArrowRight" ? 1 : -1;
      if (e.key === "F2" || e.key === "Enter" || e.key === " ") {
        pane.selected = note.id;
        refresh(pane);
        inspect.show(pane, dial ? "dial" : "body", note.start + note.length / 2, true);
      } else if (e.key === "Delete" && !dial) submit(pane, { type: "remove", note });
      else if (e.key === "r" && drag?.pane === pane) {
        submit(other(pane), editNote(note, { velocity: note.velocity === 127 ? 126 : note.velocity + 1 }));
      } else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
        if (dial || e.altKey) submit(pane, editNote(note, { velocity: clamp(note.velocity + direction, 1, 127) }));
        else if (e.key === "ArrowUp" || e.key === "ArrowDown") submit(pane, editNote(note, { pitch: clamp(note.pitch + direction, 60, 67) }));
        else {
          const intent = e.shiftKey ? "resize" : "move";
          submit(pane, editNote(note, interpret(note, intent, baseValue(note, intent) + direction)));
        }
      } else return;
      e.preventDefault();
    }, { signal });
  }

  shell.addEventListener("pointermove", e => {
    if (pan?.pointer === e.pointerId) {
      pan.moved ||= Math.hypot(e.clientX - pan.x, e.clientY - pan.y) >= 3;
      if (pan.moved) pan.pane.scroll.scrollLeft = pan.offset + pan.x - e.clientX;
    } else sample(e, "move");
  }, { signal });
  shell.addEventListener("pointerup", e => {
    if (pan?.pointer === e.pointerId) {
      const { pane, moved, x, y } = pan;
      cleanup();
      if (!moved && Math.hypot(x - e.clientX, y - e.clientY) < 3) add(pane, {
        start: clamp(Math.floor(logical(pane, x)), 1, end - 1), pitch: pitchAt(pane, y),
        length: 1, velocity: selected(pane)?.velocity ?? 90,
      });
    } else sample(e, "release");
  }, { signal });
  for (const type of ["lostpointercapture", "pointercancel"] as const) shell.addEventListener(type, e => {
    if (e.pointerId === drag?.event.pointerId || e.pointerId === pan?.pointer) cancel("lost-capture");
  }, { signal });
  window.addEventListener("keydown", e => {
    if (e.key === "Escape" && !e.isComposing) { cancel("escape"); dismiss(); }
  }, { signal });
  window.addEventListener("blur", () => { cancel("blur"); audio.stop(); }, { signal });
  return { dispose() {
    if (signal.aborted) return;
    controls.abort();
    resize.disconnect();
    unsubscribe();
    cancel("revoked");
    audio.dispose();
    if (!options.document) doc.dispose();
    shell.remove();
  } };
}
