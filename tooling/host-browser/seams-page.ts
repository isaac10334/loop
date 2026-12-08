/** Self-contained browser smoke for LK-58 (120 Hz live readout), LK-59 (viewport input), and LK-60 (awaited restart). */
import {
  browser,
  bootstrapBrowser,
  createBrowserEntryLifecycle,
  createDomSurface,
  createViewportInputOwner,
  semanticDom,
  setup,
  ViewportInputError,
  type BrowserRuntime,
  type ViewportInputEvent,
  type ViewportInputGrant,
} from "@loop-kit/host-browser";
import { h, type Surface } from "@loop-kit/ui";
import type { ResolvedHostPlan } from "@loop-kit/host";

const assert = (v: unknown, text: string) => { if (!v) throw new Error(text); };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function runLiveReadout120Hz() {
  const root = document.querySelector<HTMLElement>("#live-root")!;
  const surface = createDomSurface({ root });
  const scopeAbort = new AbortController();
  try {
    await surface.render({
      revision: 0,
      root: h(
        "column",
        { key: "hud" },
        h("metric", { key: "fps", label: "FPS", text: "0.0" }),
        h("text", { key: "coords", text: "0,0,0" }),
        h("input", { key: "search", label: "Search", value: "hello world" }),
        h("button", { key: "action", label: "Action", text: "Action" }),
      ),
    });
    const inputBefore = root.querySelector<HTMLInputElement>('[data-loop-key="search"]')!;
    const buttonBefore = root.querySelector<HTMLButtonElement>('[data-loop-key="action"]')!;
    const fpsBefore = root.querySelector<HTMLElement>('[data-loop-key="fps"]')!;
    inputBefore.focus();
    inputBefore.setSelectionRange(1, 4);

    const live = surface.createLiveReadout({ maxHz: 120, signal: scopeAbort.signal });
    let rejectedInteractive = false;
    try { live.update({ key: "search", text: "blocked" }); } catch { rejectedInteractive = true; }
    assert(rejectedInteractive, "Live readout must reject interactive sibling targets");

    const startedAt = performance.now();
    let maxUpdateMs = 0;
    for (let i = 1; i <= 30; i++) {
      const t0 = performance.now();
      live.updateMany([
        { key: "fps", text: `${(119 + (i % 3) * 0.5).toFixed(1)}` },
        { key: "coords", text: `${i},${i * 2},${i * 3}` },
      ]);
      const dt = performance.now() - t0;
      if (dt > maxUpdateMs) maxUpdateMs = dt;
      await sleep(8);
    }
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const elapsedMs = performance.now() - startedAt;

    assert(root.querySelector('[data-loop-key="search"]') === inputBefore, "Sibling input must not be recreated");
    assert(root.querySelector('[data-loop-key="action"]') === buttonBefore, "Sibling button must not be recreated");
    assert(root.querySelector('[data-loop-key="fps"]') === fpsBefore, "Metric element must be patched in-place");
    assert(document.activeElement === inputBefore, "Active keyboard focus must be preserved");
    assert(inputBefore.selectionStart === 1 && inputBefore.selectionEnd === 4, "Input selection range must be preserved");
    assert(fpsBefore.getAttribute("aria-live") === "off", "High-frequency telemetry defaults to aria-live=off");
    assert(root.querySelector('[data-loop-key="coords"]')?.textContent === "30,60,90", "Final telemetry patch applied");
    assert(maxUpdateMs < 8, `Per-update budget exceeded: ${maxUpdateMs}ms`);

    const beforeDispose = live.inspect();
    scopeAbort.abort();
    const afterDispose = live.inspect();
    assert(afterDispose.closed && !afterDispose.scheduled && surface.inspect().liveChannels === 0, "Scope abort must clean up live readout channel");
    return {
      appliedUpdates: beforeDispose.appliedUpdates,
      coalescedUpdates: beforeDispose.coalescedUpdates,
      maxUpdateMs: Number(maxUpdateMs.toFixed(3)),
      elapsedMs: Number(elapsedMs.toFixed(1)),
      siblingIdentityPreserved: true,
      focusAndSelectionPreserved: true,
      disposedCleanly: true,
    };
  } finally {
    scopeAbort.abort();
    surface.dispose();
  }
}

async function runViewportInputLifecycle() {
  const container = document.querySelector<HTMLElement>("#vp-root")!;
  container.replaceChildren();
  const canvasA = document.createElement("canvas");
  const canvasB = document.createElement("canvas");
  container.append(canvasA, canvasB);

  const ownerA = createViewportInputOwner({ target: canvasA });
  const ownerB = createViewportInputOwner({ target: canvasB });
  try {
    const forged: ViewportInputGrant = { id: "forged", pointerLock: true, keyboardCapture: true };
    let forgedDenied = false;
    try { ownerA.openSession({ grant: forged }); } catch (e) { forgedDenied = e instanceof ViewportInputError && e.code === "E_VIEWPORT_INPUT_DENIED"; }
    assert(forgedDenied, "Forged grant must be denied");

    const foreignGrant = ownerB.grant({ pointerLock: true, keyboardCapture: true });
    let foreignDenied = false;
    try { ownerA.openSession({ grant: foreignGrant }); } catch (e) { foreignDenied = e instanceof ViewportInputError && e.code === "E_VIEWPORT_INPUT_DENIED"; }
    assert(foreignDenied, "Foreign owner grant must be denied");

    const scopeA = new AbortController();
    const grantA = ownerA.grant({ pointerLock: true, keyboardCapture: true, allowedCodes: ["KeyW"] });
    const sessionA = ownerA.openSession({ grant: grantA, signal: scopeA.signal });
    const sessionB = ownerB.openSession({ grant: foreignGrant });
    const eventsA: ViewportInputEvent[] = [];
    sessionA.subscribe((e) => eventsA.push(e));

    sessionA.startKeyboardCapture();
    sessionB.startKeyboardCapture();
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", key: "w" }));
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyZ", key: "z" }));
    assert(eventsA.filter((e) => e.kind === "key-down").length === 1, "Only allowedCodes delivered");

    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", key: "Escape" }));
    assert(!sessionA.keyboardCaptured && sessionA.inspect().listeners === 0, "Escape must release capture and listeners");

    sessionA.startKeyboardCapture();
    sessionA.setMode("idle");
    assert(!sessionA.keyboardCaptured && sessionA.inspect().listeners === 0, "Mode switch must release capture");

    sessionA.startKeyboardCapture();
    sessionB.startKeyboardCapture();
    scopeA.abort();
    assert(!sessionA.active && sessionA.inspect().listeners === 0 && ownerA.inspect().activeSessions === 0, "Scope abort must clean up A");
    assert(sessionB.active && sessionB.keyboardCaptured, "Independent instance B must survive A teardown");

    ownerB.dispose();
    assert(!sessionB.active && ownerB.inspect().listeners === 0, "Owner B disposal must remove all listeners");
    return {
      forgedDenied,
      foreignDenied,
      escapeReleased: true,
      modeSwitchReleased: true,
      independentIsolation: true,
      zeroLeakedListeners: ownerA.inspect().listeners === 0 && ownerB.inspect().listeners === 0,
    };
  } finally {
    ownerA.dispose();
    ownerB.dispose();
    container.replaceChildren();
  }
}

async function runAwaitedRestart() {
  const mount = document.querySelector<HTMLElement>("#restart-root")!;
  mount.replaceChildren();
  const trace: string[] = [];
  let seq = 0;

  const kit = browser();
  const plugin = semanticDom({ key: "dom", root: "#restart-root" });
  const ref = (specifier: string, name: string) => ({ specifier, export: name, sha256: "0".repeat(64) });
  const restartPlan: ResolvedHostPlan = {
    schemaVersion: 1,
    protocolVersion: 1,
    planId: "restart-smoke",
    features: [],
    targetId: "web",
    kind: "browser",
    kit: kit.identity,
    profile: kit.profile,
    coordinator: ref(kit.coordinator.specifier, kit.coordinator.export),
    kitOptions: kit.options,
    hosts: kit.hosts,
    toolchain: [],
    inputs: { sourceSnapshotDigest: "fixture", configDigest: "fixture", lockDigests: [], modules: [] },
    plugins: [{ key: plugin.key, identity: plugin.identity, hooks: [], contributions: plugin.runtime.map((c) => ({ ...c, entry: ref(c.entry.specifier, c.entry.export) })) }],
    application: ref("restart-app", "start"),
    dependencyEdges: [],
    buildRecipes: [],
    descriptors: {},
    cache: "disabled",
    provenance: {},
  };

  const lifecycle = createBrowserEntryLifecycle((signal) =>
    bootstrapBrowser({
      plan: restartPlan,
      root: mount,
      signal,
      modules: {
        "@loop-kit/host-browser": { setup },
        "restart-app": {
          async start(ctx: { surface: Surface; scope: BrowserRuntime["scope"] }) {
            const id = ++seq;
            trace.push(`start:${id}`);
            ctx.scope.defer(async () => {
              trace.push(`dispose-begin:${id}`);
              await sleep(10);
              trace.push(`dispose-end:${id}`);
            });
            await ctx.surface.render({ revision: 0, root: h("text", { key: "gen", text: `gen-${id}` }) });
          },
        },
      },
    }),
  );

  try {
    await lifecycle.start();
    assert(mount.textContent === "gen-1" && lifecycle.generation === 1, "Initial generation mounted");
    await Promise.all([lifecycle.restart("r1"), lifecycle.restart("r2")]);
    assert(mount.textContent === "gen-3" && lifecycle.generation === 3, "Serialized awaited restarts mounted gen-3");
    assert(
      JSON.stringify(trace) === JSON.stringify(["start:1", "dispose-begin:1", "dispose-end:1", "start:2", "dispose-begin:2", "dispose-end:2", "start:3"]),
      `Unexpected restart order: ${trace.join(",")}`,
    );
    await lifecycle.dispose("done");
    assert(trace.at(-1) === "dispose-end:3" && mount.textContent === "", "Final disposal cleaned up DOM");
    return { generation: lifecycle.generation, trace };
  } finally {
    await lifecycle.dispose("finally");
    mount.replaceChildren();
  }
}

(async () => {
  try {
    const result = {
      liveReadout120Hz: await runLiveReadout120Hz(),
      viewportInputLifecycle: await runViewportInputLifecycle(),
      awaitedRestart: await runAwaitedRestart(),
    };
    (globalThis as Record<string, unknown>).seamsSmokeReceipt = { result };
  } catch (error) {
    (globalThis as Record<string, unknown>).seamsSmokeReceipt = { error: String(error) };
  }
})();
