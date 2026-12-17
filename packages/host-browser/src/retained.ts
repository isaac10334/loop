/** Retained, host-owned DOM. Only validated frame snapshots reach this module. */
import type { UiEvent, UiFrame, UiNode } from "@loop-kit/ui";

const tags: Record<string, string> = {
  text: "span", metric: "output", button: "button", popover: "button", input: "input",
  range: "input", toggle: "input", select: "select", list: "ul", tree: "ul", table: "div",
};
const roles: Record<string, string> = { list: "listitem", tree: "treeitem", table: "row" };
interface Entry {
  node: UiNode;
  element: HTMLElement;
  text?: Text;
  parent?: UiNode;
  /** Last value applied outside composition; not necessarily the native draft. */
  model?: string;
  /** Changes after any loss of eligibility, even if the element survives. */
  readout?: symbol;
}

function attribute(el: HTMLElement, name: string, value: string | undefined) {
  const previous = el.getAttribute(name);
  if (value === undefined) {
    if (previous !== null) el.removeAttribute(name);
  } else if (previous !== value) el.setAttribute(name, value);
}

/** The document reports the shadow host, not the focused control inside it. */
export function activeIn(root: HTMLElement): Element | null {
  const scope = (root.getRootNode?.() ?? root.ownerDocument) as Document | ShadowRoot;
  const active = scope.activeElement;
  return active && root.contains(active) ? active : null;
}

function patch(entry: Entry, previous: Entry | undefined, composing: boolean, focused: boolean) {
  const { element: el, node, text, parent } = entry;
  const disabled = !!(node.disabled || node.loading);
  const role = parent && roles[parent.type];
  attribute(el, "role", role ?? (node.type === "tree" || node.type === "table" ? node.type : undefined));
  attribute(el, "tabindex", role ? disabled ? "-1" : "0" : undefined);
  attribute(el, "aria-label", node.label || undefined);
  attribute(el, "aria-busy", node.loading ? "true" : undefined);
  // Frame content owns the baseline after a live patch.
  attribute(el, "aria-live", undefined);
  if (text) {
    const value = node.text ?? (typeof node.icon === "string" ? node.icon : "");
    if (text.data !== value) text.data = value;
    if (node.type !== "button" && node.type !== "popover") return;
  }
  const control = el as HTMLInputElement | HTMLButtonElement | HTMLSelectElement;
  // Some browsers defer implicit blur on disable until after the next commit.
  // End ownership now, while the old control cannot publish into the new revision.
  if (disabled && focused) control.blur();
  if (control.disabled !== disabled) control.disabled = disabled;
  if (node.type === "select") {
    const select = el as HTMLSelectElement;
    const opts = node.options ?? [];
    if (opts.length !== select.length || opts.some((o, i) => o.value !== select.options[i]!.value || o.label !== select.options[i]!.textContent)) {
      select.replaceChildren(...opts.map(o => {
        const option = el.ownerDocument.createElement("option");
        option.value = o.value;
        option.textContent = o.label;
        return option;
      }));
    }
    const value = typeof node.value === "string" ? node.value : opts[0]?.value ?? "";
    if (select.value !== value) select.value = value;
  } else if (node.type === "range") {
    const input = el as HTMLInputElement;
    for (const prop of ["min", "max", "step", "value"] as const) {
      const value = String(node[prop]);
      if (input[prop] !== value) input[prop] = value;
    }
  } else if (node.type === "toggle") {
    const input = el as HTMLInputElement;
    if (input.checked !== (node.value === true)) input.checked = node.value === true;
  } else if (node.type === "input") {
    // Native change commits on blur. Reassigning even a still-current model
    // value can erase an uncommitted draft, selection, undo or IME preedit.
    const input = el as HTMLInputElement;
    const value = typeof node.value === "string" ? node.value : "";
    entry.model = composing ? previous?.model ?? "" : value;
    if (!composing && (previous?.model !== value || !focused || disabled) && input.value !== value) {
      input.value = value;
    }
  }
}

function create(doc: Document, node: UiNode): Entry {
  const element = doc.createElement(tags[node.type] ?? "div");
  const entry: Entry = { node, element };
  element.dataset.loopKey = node.key;
  if (node.type === "row" || node.type === "column") element.dataset.layout = node.type;
  if (node.type === "button" || node.type === "popover") (element as HTMLButtonElement).type = "button";
  if (node.type === "input" || node.type === "toggle" || node.type === "range") {
    const input = element as HTMLInputElement;
    input.type = node.type === "toggle" ? "checkbox" : node.type === "range" ? "range" : "text";
    if (node.type === "input") input.maxLength = 4096;
  } else if (node.type !== "select") {
    entry.text = doc.createTextNode("");
    element.append(entry.text);
  }
  return entry;
}

function place(parent: HTMLElement, element: HTMLElement, before: Element | null) {
  if (before === element) return;
  // Chrome's atomic move keeps native focus and IME even when a whole row moves.
  const atomic = parent as HTMLElement & { moveBefore?(node: Node, before: Node | null): void };
  if (element.isConnected && parent.isConnected && typeof atomic.moveBefore === "function") {
    atomic.moveBefore(element, before);
  } else if (before) parent.insertBefore(element, before);
  else parent.append(element);
}

/** Five stable delegated listeners; a detached or replaced key has no event authority. */
export function retainedDom(root: HTMLElement, send: (event: Omit<UiEvent, "sequence">) => void) {
  const doc = root.ownerDocument;
  let entries = new Map<string, Entry>();
  const composing = new WeakSet<HTMLElement>();
  let revision = -1, committing = false, disposed = false;
  const listen = (event: Event) => {
    if (committing) return;
    const start = event.target as HTMLElement | null;
    if (!start || !root.contains(start)) return;
    for (let el: HTMLElement | null = start; el && el !== root; el = el.parentElement) {
      const entry = entries.get(el.dataset.loopKey ?? "");
      if (!entry || entry.element !== el) continue;
      const { node, parent } = entry;
      if (event.type === "compositionstart") { composing.add(el); return; }
      if (event.type === "compositionend") { composing.delete(el); return; }
      if (node.disabled || node.loading) return;
      if (event.type === "change") {
        const input = el as HTMLInputElement;
        const value = node.type === "toggle" ? input.checked : node.type === "range" ? input.valueAsNumber : input.value;
        send({ key: node.key, revision, type: "change", value });
        return;
      }
      if (event.type === "click" && (node.type === "button" || node.type === "popover")) {
        send({ key: node.key, revision, type: "activate" });
        return;
      }
      // Space and Enter belong to the native editor, not its containing row.
      if (["input", "toggle", "select", "range", "button", "popover"].includes(node.type)) return;
      if (parent && roles[parent.type]) {
        if (event.type === "keydown") {
          const key = event as KeyboardEvent;
          if (el !== start || key.isComposing || (key.key !== "Enter" && key.key !== " ")) return;
          event.preventDefault();
        }
        send({ key: parent.key, revision, type: "select", value: node.key });
        return;
      }
    }
  };
  const events = ["click", "change", "keydown", "compositionstart", "compositionend"];
  for (const type of events) root.addEventListener(type, listen);
  return {
    get listeners() { return events.length; },
    get(key: string) { return entries.get(key); },
    commit(frame: UiFrame) {
      // Moving an ancestor without moveBefore can blur its editor before we
      // patch the descendant. Keep the original focus identity for this commit.
      const active = activeIn(root) as HTMLInputElement | null;
      const key = active?.dataset.loopKey;
      const selection = key && active?.type === "text" ? [active.selectionStart, active.selectionEnd, active.selectionDirection] as const : undefined;
      const next = new Map<string, Entry>();
      function plan(node: UiNode, parent?: UiNode) {
        const old = entries.get(node.key);
        const entry: Entry = old?.node.type === node.type ? { node, element: old.element, ...(old.text && { text: old.text }) } : create(doc, node);
        if (parent) entry.parent = parent;
        if (!node.children?.length && (node.type === "text" || node.type === "metric")) {
          entry.readout = old?.element === entry.element && old.readout ? old.readout : Symbol();
        }
        next.set(node.key, entry);
        node.children?.forEach(child => plan(child, node));
      }
      plan(frame.root);
      function mount(container: HTMLElement, nodes: readonly UiNode[], parent?: UiNode) {
        let cursor = container.firstElementChild;
        for (const node of nodes) {
          // Skip disappearing children instead of moving all their surviving siblings.
          while (cursor) {
            const planned = next.get((cursor as HTMLElement).dataset.loopKey ?? "");
            if (planned?.element === cursor && planned.parent === parent) break;
            cursor = cursor.nextElementSibling;
          }
          const entry = next.get(node.key)!;
          const old = entries.get(node.key);
          if (node.disabled || node.loading) composing.delete(entry.element);
          patch(entry, old?.element === entry.element ? old : undefined, composing.has(entry.element), entry.element === active);
          if (disposed) return;
          // Even atomic moves can discard Chrome's native undo stack. Leave
          // the focused branch in place and move its siblings around it.
          const pinned = active && entry.element.parentElement === container && entry.element.contains(active);
          if (!pinned) place(container, entry.element, cursor);
          if (disposed) return;
          if (node.children?.length) mount(entry.element, node.children, node);
          // A descendant may just have adopted what used to be our next sibling.
          cursor = entry.element.nextElementSibling;
        }
      }
      committing = true;
      try {
        if (revision < 0) root.replaceChildren();
        mount(root, [frame.root]);
        for (const [id, old] of entries) if (next.get(id)?.element !== old.element) old.element.remove();
        if (disposed) return;
        entries = next;
        revision = frame.revision;
        const focused = key && entries.get(key)?.element;
        if (focused && activeIn(root) !== focused) {
          focused.focus({ preventScroll: true });
          if (selection && (focused as HTMLInputElement).type === "text") {
            (focused as HTMLInputElement).setSelectionRange(selection[0], selection[1], selection[2] ?? "none");
          }
        }
      } finally { committing = false; }
    },
    dispose() {
      disposed = true;
      for (const type of events.splice(0)) root.removeEventListener(type, listen);
      entries.clear();
    },
  };
}
