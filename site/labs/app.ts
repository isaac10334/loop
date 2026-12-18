import { createDomSurface } from "@loop-kit/host-browser";
import { charts, rosette } from "./art.js";
import { labMarkup, programs, type Example } from "./markup.js";
import { plateMemory } from "./memory.js";
import { createSession } from "./session.js";

/** The caller owns routing and gives this view an exclusive mount until disposal. */
export function mountLab(root: HTMLElement, example: Example): () => void {
  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  let release = bind(root, example);
  // A cached history entry must not resurrect a grant, stale draft, or cleared plate.
  window.addEventListener("pagehide", () => release(), { signal });
  window.addEventListener("pageshow", event => {
    if (event.persisted) {
      release();
      release = bind(root, example);
    }
  }, { signal });
  return () => { lifecycle.abort(); release(); };
}

function bind(root: HTMLElement, example: Example) {
  if (!root.querySelector(`:scope > .loop-lab[data-lab="${example}"]`)) root.innerHTML = labMarkup(example);
  const controls = root.querySelector<HTMLElement>(".lab-controls")!;
  const art = root.querySelector<HTMLElement>(".lab-art")!;
  const save = root.querySelector<HTMLAnchorElement>("[data-lab-save]")!;
  const file = root.querySelector<HTMLAnchorElement>("[data-lab-file]")!;
  // The browser bundle lives in <deployment>/assets/. Never key by a search or hash.
  const memory = example === "transform" ? plateMemory(new URL("../", import.meta.url).pathname, () => sessionStorage) : undefined;
  const surface = createDomSurface({ root: controls });
  let disposeSession: (() => void) | undefined;
  let revision = 0;
  let disposed = false;
  let lastDial: object | undefined;
  file.href = URL.createObjectURL(new Blob([programs[example]], { type: "text/plain" }));
  file.hidden = false;

  function draw(session: Awaited<ReturnType<typeof createSession>>) {
    const { state } = session;
    if (state.example === "relay") {
      art.innerHTML = `${charts(state)}<p>● received · × denied · – – tide</p>`;
    } else if (lastDial !== state.plotter.dial) {
      const { dial } = state.plotter;
      const svg = rosette(dial);
      art.innerHTML = `${svg}<p>Active · ${dial.lobes} lobes · twist ${dial.twist}</p>`;
      if (save.href) URL.revokeObjectURL(save.href);
      save.href = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
      save.hidden = false;
      lastDial = dial;
    }
    controls.dataset.alert = String(state.example === "transform" ? state.rejected : state.stream?.south.listening === false);
    // A frame commits synchronously. Keep reading events rather than waiting for the next paint.
    const focused = root.ownerDocument.activeElement;
    const button = focused instanceof HTMLButtonElement && controls.contains(focused) ? focused : undefined;
    void surface.render({ revision: revision++, root: session.controls(memory?.note) });
    if (button && (button.disabled || !controls.contains(button))) {
      const next = button.dataset.loopKey === "grant" ? "revoke" : button.dataset.loopKey === "activate" ? "rollback"
        : example === "relay" ? "replay" : "validate";
      controls.querySelector<HTMLButtonElement>(`[data-loop-key="${next}"]`)?.focus({ preventScroll: true });
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    surface.dispose();
    disposeSession?.();
    URL.revokeObjectURL(file.href);
    if (save.href) URL.revokeObjectURL(save.href);
    root.replaceChildren();
  }

  async function run() {
    const session = await createSession(example, memory?.read());
    if (disposed) return session.dispose();
    disposeSession = session.dispose;
    draw(session);
    while (!disposed) {
      const event = await surface.nextEvent();
      if (!event || disposed) return;
      await session.dispatch(event);
      if (disposed) return;
      const { state } = session;
      if (event.key === "reset") memory?.clear();
      else if (state.example === "transform" && lastDial !== state.plotter.dial) memory?.write(state.plotter.plates);
      draw(session);
    }
  }
  void run().catch(error => {
    if (disposed) return;
    dispose();
    root.innerHTML = labMarkup(example);
    console.error("Could not run the example", error);
  });
  return dispose;
}
