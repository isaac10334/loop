/** Browser-only fixture: two independent roots, no renderer internals or full-collection frame. */
import { createDomSurface, createWindowedList } from "@loop-kit/host-browser";
import { h, type UiNode } from "@loop-kit/ui";

function check(value: unknown, message: string): asserts value { if (!value) throw Error(message); }
function denied(fn: () => unknown) {
  try { fn(); } catch { return; }
  throw Error("Expected synchronous rejection");
}
function clean(state: ReturnType<ReturnType<typeof createDomSurface>["inspect"]>) {
  check(state.closed && !state.listeners && !state.pendingEventReads && !state.pendingFrames && !state.liveChannels, "Resource leak");
}
const root = document.querySelector<HTMLElement>("#panel")!;
const viewport = document.querySelector<HTMLElement>("#notes")!;
const surface = createDomSurface({ root });
const title = (value = "draft", disabled = false) => h("input", { key: "title", label: "Notebook", value, disabled });
const button = () => h("button", { key: "pin", label: "Pin", text: "Pin" });
const counter = (text: string) => h("metric", { key: "count", text });
function commit(revision: number, ...nodes: UiNode[]) {
  return surface.render({ revision, root: h("row", { key: "panel" }, ...nodes) });
}

async function contracts() {
  await commit(0, title(), button(), counter("0"));
  const old = root.querySelector("button")!;
  const editor = root.querySelector("input")!;
  editor.focus();
  editor.setSelectionRange(1, 4, "backward");
  const live = surface.createLiveReadout();
  live.updateMany([{ key: "count", text: "obsolete" }]);
  const removed = commit(1, button(), title());
  const inserted = commit(2, counter("new"), button(), title());
  await Promise.all([removed, inserted]);
  check(root.querySelector("output")!.textContent === "new" && live.inspect().droppedUpdates === 1, "Late patch reached replacement");
  check(editor === document.activeElement && old === root.querySelector("button"), "Lost keyed control");
  check(editor.selectionDirection === "backward" && editor.selectionStart === 1 && editor.selectionEnd === 4, "Lost backward range");
  live.update({ key: "count", text: "live" });
  const deadline = performance.now() + 1500;
  while (live.inspect().scheduled && performance.now() < deadline) await new Promise(requestAnimationFrame);
  check(root.querySelector("output")!.textContent === "live" && live.inspect().appliedUpdates === 1, "Live channel regressed");
  const html = root.innerHTML;
  const observer = new MutationObserver(() => { throw Error("Mutation during denial"); });
  observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  denied(() => commit(3, title(), title()));
  denied(() => commit(3, title(), h("text", { key: "large", text: "x".repeat(4097) })));
  denied(() => commit(1, title("wrong")));
  denied(() => commit(3, title(), h("input", { key: "missing-label" })));
  denied(() => surface.event({ key: "pin", type: "activate", revision: 1, sequence: 1 }));
  check(!observer.takeRecords().length && root.innerHTML === html && surface.frame?.revision === 2 && editor === document.activeElement, "Denial was not atomic");
  observer.disconnect();
  old.click();
  const event = await surface.nextEvent();
  check(event?.key === "pin" && event.revision === 2 && event.sequence === 1, "Wrong event generation");
  denied(() => surface.event(event));
  await commit(3, h("column", { key: "container" }, title()), counter("ok"));
  check(editor === document.activeElement, "Cross-parent move lost focus");
  await commit(4, title(), button());
  const current = root.querySelector("button")!;
  old.click(); current.click();
  check((await surface.nextEvent())?.sequence === 2 && current !== old, "Detached input accepted");
  editor.value = "reject me";
  editor.blur();
  await commit(5, title());
  check(editor.value === "draft", "Model cannot reject a draft after blur");
  editor.focus();
  let rejected = false;
  editor.addEventListener("blur", () => { denied(() => commit(7, title("nested"))); rejected = true; }, { once: true });
  await commit(6, title("draft", true));
  check(rejected && surface.frame?.revision === Number(6), `Nested render stole revision: rejected=${rejected}, revision=${surface.frame?.revision}, disabled=${editor.disabled}, focused=${editor === document.activeElement}`);
  await commit(7, title(), counter("ready"));
  editor.focus();
  editor.addEventListener("blur", () => surface.dispose(), { once: true });
  const waiting = surface.nextEvent();
  const end = commit(8, title("draft", true), button());
  check(!root.childElementCount && live.inspect().closed && await waiting === undefined, "Blur resurrected disposed renderer");
  await end;
  clean(surface.inspect());

  // Reparenting the next sibling during descent must not confuse the outer
  // cursor or displace a focused editor relative to its siblings.
  const order = createDomSurface({ root });
  const b = h("text", { key: "b", text: "B" }), d = h("text", { key: "d", text: "D" });
  await order.render({ revision: 0, root: h("column", { key: "top" }, h("row", { key: "a" }), b, title(), d) });
  const pinned = root.querySelector("input")!;
  pinned.focus();
  await order.render({ revision: 1, root: h("column", { key: "top" }, h("row", { key: "a" }, b), d, title()) });
  const keys = Array.from(root.querySelectorAll<HTMLElement>("[data-loop-key]"), el => el.dataset.loopKey);
  check(keys.join() === "top,a,b,d,title" && document.activeElement === pinned, `Wrong reparent order: ${keys}`);
  const k = h("text", { key: "k", text: "K" }), s = h("text", { key: "s", text: "S" });
  await order.render({ revision: 2, root: h("column", { key: "top" }, h("row", { key: "a" }, k, s), b, d) });
  await order.render({ revision: 3, root: h("column", { key: "top" }, h("row", { key: "a" }, b, k), d, s) });
  check(root.textContent === "BKDS" && root.firstElementChild?.children.length === 3, "Crossed moves lost the outer insertion point");
  order.dispose();
  clean(order.inspect());
  return surface.inspect();
}

// The driver types a real draft between setup and the returned continuation.
function fallbackEdit() {
  const panel = createDomSurface({ root });
  const show = (revision: number, right: boolean, disabled = false) => {
    const branch = h("row", { key: "branch" }, title("draft", disabled));
    return panel.render({ revision, root: h("column", { key: "stage" },
      h("column", { key: "left" }, right ? null : branch),
      h("column", { key: "right" }, right ? branch : null)) });
  };
  void show(0, false);
  const destination = root.querySelector<HTMLElement>('[data-loop-key="right"]')!;
  // Force only this move down the non-atomic path, without changing a prototype.
  Object.defineProperty(destination, "moveBefore", { value: undefined });
  const editor = root.querySelector("input")!, branch = editor.parentElement!;
  editor.focus();
  editor.select();
  return async () => {
    let refocused = false;
    editor.addEventListener("focus", () => { refocused = true; }, { once: true });
    editor.setSelectionRange(1, 5, "backward");
    await show(1, true);
    check(branch.parentElement === destination && editor.parentElement === branch, "Nested branch was not retained");
    check(refocused && document.activeElement === editor, "Fallback move did not restore focus");
    const result = { draft: editor.value, selection: [editor.selectionStart, editor.selectionEnd, editor.selectionDirection] };
    await show(2, true, true);
    check(editor.disabled && editor.value === "draft" && document.activeElement !== editor, "Disabled editor retained a draft");
    panel.dispose();
    clean(panel.inspect());
    return result;
  };
}

function shadowEdit() {
  const host = document.body.appendChild(document.createElement("div"));
  const shadow = host.attachShadow({ mode: "closed" });
  const scroller = shadow.appendChild(document.createElement("div"));
  Object.assign(scroller.style, { height: "88px", overflow: "auto" });
  const windowed = createWindowedList({ root: scroller, key: "shadow", label: "Shadow notes", rowHeight: 44, overscan: 0,
    count: () => notes.length, indexOf: key => positions.get(key) ?? -1,
    row: i => h("row", { key: notes[i]!.key }, h("input", { key: `field-${i}`, label: "Title", value: "draft" })),
    onError: error => { throw error; } });
  const editor = scroller.querySelector("input")!;
  editor.focus({ preventScroll: true });
  editor.select();
  return async () => {
    check(document.activeElement === host && shadow.activeElement === editor, "Expected shadow-retargeted focus");
    editor.setSelectionRange(1, 5, "backward");
    await windowed.refresh();
    check(editor.value === "local draft", "Shadow refresh reset a focused draft");
    scroller.scrollTop = 44 * 20;
    await windowed.refresh();
    check(shadow.activeElement === editor && scroller.contains(editor), "Shadow scroll unmounted the focused editor");
    const result = { draft: editor.value, selection: [editor.selectionStart, editor.selectionEnd, editor.selectionDirection],
      keys: windowed.frame!.root.children!.map(row => row.key) };
    editor.blur();
    await windowed.refresh();
    check(!editor.isConnected && windowed.inspect().mounted === 2, "Shadow blur did not release the pinned row");
    windowed.dispose();
    clean(windowed.inspect());
    host.remove();
    return result;
  };
}

const notes = Array.from({ length: 10_000 }, (_, index) => ({ key: `note-${index}`, title: `Observation ${index + 1}` }));
const positions = new Map<string, number>();
function index() { positions.clear(); notes.forEach((note, i) => positions.set(note.key, i)); }
index();
let updates = 0, visits = 0, invalid = false;
const errors: string[] = [];
const row = (i: number) => {
  visits++;
  const note = notes[i]!;
  return h("row", { key: invalid ? "bad key" : note.key },
    h("text", { key: `n-${note.key}`, text: String(i + 1).padStart(5, "0") }),
    h("input", { key: `edit-${note.key}`, label: `Title ${i + 1}`, value: note.title }),
    h("text", { key: `v-${note.key}`, text: `${updates} edits` }));
};
function open(signal: AbortSignal) {
  return createWindowedList({ root: viewport, count: () => notes.length, indexOf: key => positions.get(key) ?? -1,
    key: "notes", label: "Field notes", rowHeight: 44, overscan: 3, row, signal, onError: error => errors.push(String(error)) });
}
const controller = new AbortController();
const list = open(controller.signal);
const find = (key: string) => viewport.querySelector<HTMLElement>(`[data-loop-key="${key}"]`)!;
function bounds() {
  const state = list.inspect();
  const top = viewport.scrollTop, visible = Math.ceil((top + viewport.clientHeight) / 44) - Math.floor(top / 44);
  const max = visible + 6 + 1;
  const elements = viewport.querySelectorAll("*").length;
  const bytes = new TextEncoder().encode(JSON.stringify(list.frame)).length;
  check(state.mounted <= max && elements === 1 + state.mounted * 4 && bytes <= 65536, "Window exceeded mounted budget");
  for (const el of viewport.querySelectorAll<HTMLElement>("[role=listitem]")) {
    const pos = positions.get(el.dataset.loopKey!)! + 1;
    check(+el.getAttribute("aria-posinset")! === pos && +el.getAttribute("aria-setsize")! === notes.length, "Wrong accessible index");
  }
  return { top, visible, mounted: state.mounted, elements, max, bytes, visits, revision: list.frame!.revision };
}
let original: HTMLInputElement;
function select() {
  original = find("edit-note-3") as HTMLInputElement;
  original.focus();
  original.setSelectionRange(0, 11, "backward");
}
async function reorder() {
  const unaffected = find("note-5"), value = original.value;
  const selected = [original.selectionStart, original.selectionEnd, original.selectionDirection].join();
  const before = bounds();
  const extra = { key: "extra", title: "Inserted note" };
  notes.unshift(extra);
  index();
  await list.refresh();
  check(viewport.scrollTop === before.top + 44, "Insert lost the anchor");
  notes.splice(2, 0, notes.splice(4, 1)[0]!);
  index();
  await list.refresh();
  notes.shift();
  index();
  updates++;
  await list.refresh();
  check(viewport.scrollTop === before.top && find("note-5") === unaffected && find("edit-note-3") === original, "Reorder recreated a sibling");
  check(original === document.activeElement && original.value === value && [original.selectionStart, original.selectionEnd, original.selectionDirection].join() === selected, "Lost native edit");
  const revision = list.frame!.revision, html = viewport.innerHTML;
  invalid = true;
  denied(() => list.refresh());
  invalid = false;
  denied(() => list.focus(notes.length));
  check(list.frame!.revision === revision && viewport.innerHTML === html, "Invalid row consumed revision");
  await list.refresh();
  return bounds();
}
async function stress() {
  const observer = new MutationObserver(records => {
    for (const r of records) {
      added += r.addedNodes.length;
      removed += r.removedNodes.length;
      if (r.type === "characterData") text++;
      if (r.type === "attributes") attributes++;
    }
  });
  let added = 0, removed = 0, text = 0, attributes = 0;
  observer.observe(viewport, { subtree: true, childList: true, characterData: true, attributes: true });
  const latencies = [], synchronous = [];
  for (let i = 0; i < 60; i++) {
    updates++;
    const start = performance.now();
    const painted = list.refresh();
    synchronous.push(performance.now() - start);
    await painted;
    latencies.push(performance.now() - start);
  }
  observer.disconnect();
  check(!added && !removed && !attributes && text === 60 * list.inspect().mounted, "Isolated edits changed more than text");
  const ranks = (values: number[]) => {
    values.sort((a, b) => a - b);
    return [50, 95, 99, 100].map(p => values[Math.ceil(p * values.length / 100) - 1]);
  };
  return { added, removed, text, attributes, syncMs: ranks(synchronous), throughRafMs: ranks(latencies), ...bounds() };
}
async function teardown() {
  controller.abort();
  list.dispose();
  clean(list.inspect());
  denied(() => list.refresh());
  for (let i = 0; i < 20; i++) {
    const stop = new AbortController();
    const instance = open(stop.signal);
    const frame = instance.refresh(), waiting = instance.nextEvent();
    viewport.dispatchEvent(new Event("scroll"));
    stop.abort(); instance.dispose();
    await frame;
    check(await waiting === undefined && !instance.inspect().observing && !instance.inspect().mounted, "Incomplete list shutdown");
    clean(instance.inspect());
  }
  const last = visits;
  viewport.dispatchEvent(new Event("scroll"));
  await new Promise(requestAnimationFrame);
  check(visits === last && !viewport.childElementCount && errors.length === 0, `Late callback: ${errors.join()}`);
  return list.inspect();
}
function composeAndDisable() {
  const host = createDomSurface({ root });
  const show = (revision: number, value: string, disabled: boolean) => host.render({ revision, root: h("row", { key: "wrap" }, title(value, disabled),
    h("text", { key: "reused", text: "frame" }, ...(disabled ? [h("text", { key: "nested", text: "child" })] : []))
  ) });
  void show(0, "before", false);
  const field = root.querySelector("input")!;
  field.focus();
  (globalThis as typeof globalThis & { finishDisable?: () => Promise<string> }).finishDisable = async () => {
    const channel = host.createLiveReadout();
    channel.update({ key: "reused", text: "late" });
    await Promise.all([show(1, "locked", true), show(2, "recovered", false)]);
    check(channel.inspect().droppedUpdates === 1 && root.textContent === "frame", "Queued patch outlived leaf eligibility");
    const result = field.value;
    host.dispose();
    clean(host.inspect());
    return result;
  };
}
Object.assign(globalThis, { notesProof: { contracts, fallbackEdit, shadowEdit, composeAndDisable, list, select, bounds, reorder, stress, teardown,
  retained: () => original === document.activeElement && find("edit-note-3") === original,
  pulse: async () => { updates++; await list.refresh(); return original.value; },
} });
