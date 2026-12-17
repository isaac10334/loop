/** Actual browser acceptance fixture; all adapters consumed through public package roots. */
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
import { createDocumentOwner, createPolyengineSession, DocumentOperationError, type PolyengineSession, type ComponentArtifact, type DocumentGrant, type DocumentOwner } from "@loop-kit/component-polyengine";
import type { ResolvedHostPlan } from "@loop-kit/host";
const api = globalThis as unknown as { acceptance: Record<string, unknown> };
let runtime: BrowserRuntime;
const assert = (v: unknown, text: string) => { if (!v) throw new Error(text); };
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
let count = 0;
function plan(): ResolvedHostPlan {
  const kit = browser(), plugin = semanticDom({ key: "dom", root: "#app" });
  const ref = (specifier: string, name: string) => ({ specifier, export: name, sha256: "0".repeat(64) });
  return { schemaVersion: 1, protocolVersion: 1, planId: "fixture", features: [], targetId: "web", kind: "browser", kit: kit.identity, profile: kit.profile, coordinator: ref(kit.coordinator.specifier, kit.coordinator.export), kitOptions: kit.options, hosts: kit.hosts, toolchain: [], inputs: { sourceSnapshotDigest: "fixture", configDigest: "fixture", lockDigests: [], modules: [] }, plugins: [{ key: plugin.key, identity: plugin.identity, hooks: [], contributions: plugin.runtime.map(c => ({ ...c, entry: ref(c.entry.specifier, c.entry.export) })) }], application: ref("application", "start"), dependencyEdges: [], buildRecipes: [], descriptors: {}, cache: "disabled", provenance: {} };
}
async function boot() {
  runtime = await bootstrapBrowser({ plan: plan(), modules: {
    "@loop-kit/host-browser": { setup },
    application: { async start(ctx: { surface: Surface; scope: BrowserRuntime["scope"]; signal: AbortSignal }) {
      let revision = 0;
      const render = () => ctx.surface.render({ revision, root: h("column", { key: "root" }, h("text", { key: "count", text: String(count) }), h("button", { key: "increment", label: "Increment", text: "Increment" })) });
      await render();
      const task = ctx.scope.task(async () => { while (!ctx.signal.aborted) { const e = await ctx.surface.nextEvent(); if (!e || ctx.signal.aborted) return; count++; revision++; await render(); } });
      void task.result.catch(e => { if (!ctx.signal.aborted) console.error(e); });
    } },
  } });
  return true;
}
async function domChecks() {
  const root = document.querySelector<HTMLElement>("#dom-checks")!, surface = createDomSurface({ root });
  await surface.render({ revision: 0, root: h("button", { key: "go", label: "Go", text: "<img src=x onerror=alert(1)>" }) });
  assert(root.querySelectorAll("img").length === 0, "HTML escaped");
  const old = root.querySelector<HTMLButtonElement>("button")!;
  const errors: string[] = [];
  const denied = (e: Parameters<typeof surface.event>[0]) => { try { surface.event(e); errors.push("accepted"); } catch { errors.push("denied"); } };
  surface.event({ revision: 0, sequence: 1, key: "go", type: "activate" }); await surface.nextEvent();
  denied({ revision: 0, sequence: 1, key: "go", type: "activate" }); denied({ revision: 8, sequence: 2, key: "go", type: "activate" }); denied({ revision: 0, sequence: 2, key: "unknown", type: "activate" });
  old.focus();
  await surface.render({ revision: 1, root: h("button", { key: "go", label: "Go", text: "Go" }) });
  assert(document.activeElement === root.querySelector("button"), "focus restored by key");
  assert(root.querySelector("button") === old, "same key and kind retain the control");
  old.click();
  const clicked = await surface.nextEvent();
  assert(clicked?.revision === 1 && clicked.sequence === 2, "retained control uses current revision");
  await surface.render({ revision: 2, root: h("button", { key: "go", label: "Go", text: "Go", disabled: true }) });
  denied({ revision: 2, sequence: 3, key: "go", type: "activate" });
  await surface.render({ revision: 3, root: h("text", { key: "go", text: "Closed" }) });
  old.disabled = false; old.click(); // Incompatible replacement detached it.
  const waiting = surface.nextEvent(); surface.dispose(); assert(await waiting === undefined, "pending read closed");
  denied({ revision: 3, sequence: 3, key: "go", type: "activate" });
  assert(errors.every(x => x === "denied"), "all invalid events denied");
  const cleanup = surface.inspect(); assert(cleanup.listeners === 0 && cleanup.pendingEventReads === 0 && cleanup.pendingFrames === 0, "DOM ownership counters drained");
  return { escapedHtml: true, focusRestored: true, invalidEventsDenied: errors.length, pendingReadClosed: true, nextFrame: true, cleanup };
}
let rangeSurface: ReturnType<typeof createDomSurface>;
async function rangeStart() {
  const root = document.querySelector<HTMLElement>("#dom-checks")!;
  const surface = createDomSurface({ root });
  const slider = h("range", { key: "hours", label: "Hours", value: 6, min: 0, max: 24, step: 1 });
  await surface.render({ revision: 0, root: h("input", { key: "hours", label: "Hours", value: "6" }) });
  root.querySelector("input")!.focus();
  await surface.render({ revision: 1, root: h("column", { key: "hours-panel" },
    h("text", { key: "hours-caption", text: "Hours (0–24)" }), slider,
  ) });
  const input = root.querySelector("input")!;
  assert(document.activeElement === input, "focus retained when text input becomes a range");
  assert(input.type === "range" && input.min === "0" && input.max === "24" && input.step === "1" && input.valueAsNumber === 6, "native range attributes and initial value");
  rangeSurface = surface;
}
function rangeEvent() { return rangeSurface.nextEvent(); }
async function rangeStop() {
  const pending = rangeSurface.nextEvent();
  rangeSurface.dispose();
  assert(await pending === undefined && rangeSurface.inspect().listeners === 0, "range disposal closes reads and listeners");
}
async function inputs() {
  const artifacts = await (await fetch("./components.json")).json();
  return artifacts as Record<string, { artifact: ComponentArtifact; bytes: string; translation: { plan: unknown; adapters: [string, number[]][] } }>;
}
const decode = (base64: string) => Uint8Array.from(atob(base64), c => c.charCodeAt(0));
async function componentChecks() {
  const data = await inputs(), events: string[] = [], sessions: PolyengineSession[] = [];
  const owners: ReturnType<typeof createDocumentOwner>[] = [];
  const makeOwner = (source = "hello world") => { const owner = createDocumentOwner({ source, authorize: p => p === "author", beforeOperation: async operation => { events.push(`${operation}-enter`); await sleep(35); events.push(`${operation}-resume`); } }); owners.push(owner); return owner; };
  const owner = makeOwner(), grant = owner.issue({ principal: "author", read: true, write: true });
  const make = async (name: string, o = owner, g = grant, surface?: Surface, callTimeoutMs = 5000, signal?: AbortSignal) => {
    const input = data[name]!;
    const session = await createPolyengineSession({ workerUrl: new URL("./worker.js", location.href), componentBytes: decode(input.bytes), translation: { plan: input.translation.plan, adapters: new Map(input.translation.adapters.map(([k,v]) => [k, new Uint8Array(v)])) } as never, artifact: input.artifact, document: { owner: o, grant: g }, surface, callTimeoutMs, signal }); sessions.push(session); return session;
  };
  try {
    const a = await make("document");
    let settled = false; const call = a.replaceText("hello", "browser").finally(() => { settled = true; });
    await sleep(15); assert(!settled && events[0] === "read-enter", "genuine async nominal document read");
    const result = await call; assert(owner.snapshot.source === "browser world", "document CAS committed");
    const changedOwner = makeOwner(), changedGrant = changedOwner.issue({ principal: "author", read: true, write: true }), changed = await make("changed", changedOwner, changedGrant);
    const changedResult = await changed.replaceText("hello", "changed");
    assert(changedResult === "fresh-v2;revision=1;source=changed world" && data.changed!.artifact.sha256 !== data.document!.artifact.sha256, "changed source bytes change guest-produced output");
    const viewerOwner = makeOwner(), viewer = viewerOwner.issue({ principal: "author", read: true, write: false }), v = await make("document", viewerOwner, viewer);
    let denied = false; try { await v.replaceText("hello", "bad"); } catch (e) { denied = (e as { failure?: { kind: string } }).failure?.kind === "denied"; } assert(denied && viewerOwner.snapshot.revision === "0", "viewer denied");
    const deniedIngress: string[] = [];
    for (const mode of ["wrong-principal", "forged", "foreign-owner"]) {
      const o = makeOwner(), foreign = makeOwner();
      const g = mode === "forged" ? {} as typeof grant : (mode === "foreign-owner" ? foreign : o).issue({ principal: mode === "wrong-principal" ? "other" : "author", read: true, write: true });
      const s = await make("document", o, g); let failed = false;
      try { await s.replaceText("hello", "forbidden"); } catch (e) { failed = (e as { failure?: { kind: string } }).failure?.kind === "denied"; }
      assert(failed && o.snapshot.revision === "0", `${mode} nominal ingress denied`); deniedIngress.push(mode);
    }
    const cancellationSchedules: { phase: string; revision: string }[] = [];
    for (const [phase, delay, revoke] of [["cancel-before-read", 10, false], ["cancel-during-write", 50, false], ["revoke-during-write", 50, true], ["cancel-after-commit", 120, false]] as const) {
      const o = makeOwner(), g = o.issue({ principal: "author", read: true, write: true }), controller = new AbortController(), s = await make("document", o, g, undefined, 5000, controller.signal);
      const result = s.replaceText("hello", "race").then(value => ({ value }), error => ({ error }));
      const timer = sleep(delay).then(() => { if (revoke) o.revoke(g); else controller.abort(new Error(phase)); });
      const [out] = await Promise.all([result, timer]); await s.dispose();
      assert(o.snapshot.revision === (delay < 100 ? "0" : "1"), `${phase} linearization`);
      assert(delay < 100 ? "error" in out : "value" in out, `${phase} result preserved`);
      cancellationSchedules.push({ phase, revision: o.snapshot.revision });
    }
    owner.advanceGeneration(); let revoked = false; try { await a.replaceText("browser", "bad"); } catch (e) { revoked = (e as { failure?: { kind: string } }).failure?.kind === "revoked"; } assert(revoked, "generation denied");
    const raceOwner = makeOwner(), rg = raceOwner.issue({ principal: "author", read: true, write: true }), r1 = await make("document", raceOwner, rg), r2 = await make("document", raceOwner, rg);
    const race = await Promise.allSettled([r1.replaceText("hello", "A"), r2.replaceText("hello", "B")]); assert(race.filter(r => r.status === "fulfilled").length === 1 && raceOwner.snapshot.revision === "1", "one CAS winner");
    const workerBoundaryBudgets: { mode: string; error: string; revision: string; pending: number }[] = [];
    for (const mode of ["oversize-default", "invalid-at-budget", "oversized-result"]) {
      const o = makeOwner(), g = o.issue({ principal: "author", read: true, write: true }), s = await make("budget", o, g);
      let error = ""; try { await s.replaceText(mode, "ignored"); } catch (e) { error = String(e); }
      await s.dispose(); assert(error && o.snapshot.revision === "0" && s.inspect().workers === 0, "malformed/oversized result cannot cross worker boundary or mutate");
      workerBoundaryBudgets.push({ mode, error, revision: o.snapshot.revision, pending: s.inspect().pendingHostCalls });
    }
    const OriginalWorker = globalThis.Worker; let invalidRevisionHostFrames = 0;
    class ObservedWorker extends OriginalWorker {
      constructor(url: string | URL, options?: WorkerOptions) { super(url, options); this.addEventListener("message", event => { if (event.data?.type === "host" && event.data.operation === "write") invalidRevisionHostFrames++; }); }
    }
    const invalidRevisionResults: Record<string, string> = {};
    try {
      globalThis.Worker = ObservedWorker;
      for (const mode of ["overlong-revision", "overlong-utf8-revision"]) {
        const o = makeOwner(), g = o.issue({ principal: "author", read: true, write: true }), s = await make("budget", o, g);
        invalidRevisionResults[mode] = await s.replaceText(mode, "ignored"); await s.dispose();
        assert(invalidRevisionResults[mode] === "revision-rejected" && invalidRevisionHostFrames === 0 && o.snapshot.revision === "0", "decoded invalid revision rejected before host message");
      }
    } finally { globalThis.Worker = OriginalWorker; }
    const fullSource = "x".repeat(1048576), fullOwner = makeOwner(fullSource), fullGrant = fullOwner.issue({ principal: "author", read: true, write: true }), fullSession = await make("document", fullOwner, fullGrant);
    const fullResult = await fullSession.replaceText("x", "x"), fullResultBytes = new TextEncoder().encode(fullResult).byteLength;
    assert(fullOwner.snapshot.revision === "1" && fullOwner.snapshot.source === fullSource && fullResultBytes > 1048576 && fullResultBytes <= 1048832, "full-size committed source returns bounded metadata output");
    await fullSession.dispose();
    const escapedSource = "\n".repeat(530000), conflictOwner = makeOwner(escapedSource), conflictGrant = conflictOwner.issue({ principal: "author", read: true, write: true });
    const staleOwner = { ...conflictOwner, write: (grant: typeof conflictGrant, _revision: string, source: string, signal: AbortSignal) => conflictOwner.write(grant, "stale", source, signal) };
    const conflictSession = await make("document", staleOwner, conflictGrant); let escapedConflict: unknown;
    try { await conflictSession.replaceText("absent", "unchanged"); } catch (error) { escapedConflict = error; }
    const failure = (escapedConflict as { failure?: { kind?: string; value?: { source?: string } } })?.failure;
    const escapedJsonBytes = new TextEncoder().encode(JSON.stringify({ kind: "conflict", value: { revision: "0", source: escapedSource } })).byteLength;
    assert(escapedJsonBytes > 1049088 && failure?.kind === "conflict" && failure.value?.source === escapedSource && conflictOwner.snapshot.revision === "0" && !conflictSession.inspect().closed, "bounded escaped conflict survives structured-clone transport");
    await conflictSession.dispose();
    const runawayOwner = makeOwner(), runawayGrant = runawayOwner.issue({ principal: "author", read: true, write: true }), runaway = await make("runaway", runawayOwner, runawayGrant, undefined, 250);
    const start = performance.now(); let terminated = false; try { await runaway.replaceText("hello", "never"); } catch { terminated = true; }
    const forcedStopMs = performance.now() - start; assert(terminated && forcedStopMs < 1500, "bounded forced worker termination");
    const bOwner = makeOwner(), bg = bOwner.issue({ principal: "author", read: true, write: true }), b = await make("document", bOwner, bg);
    await b.replaceText("hello", "survives"); assert(bOwner.snapshot.source === "survives world", "B independent after A runaway");
    await Promise.all(sessions.map(s => s.dispose())); owners.forEach(o => o.dispose());
    const cleanup = { workers: sessions.reduce((n,s) => n + s.inspect().workers, 0), pendingGuestCalls: sessions.reduce((n,s) => n + s.inspect().pendingGuestCalls, 0), pendingHostCalls: sessions.reduce((n,s) => n + s.inspect().pendingHostCalls, 0), liveGrants: owners.reduce((n,o) => n + o.inspect().liveGrants, 0), pendingOperations: owners.reduce((n,o) => n + o.inspect().pendingOperations, 0) };
    assert(Object.values(cleanup).every(n => n === 0), "Worker/document counters drained");
    return { componentSha256: data.document!.artifact.sha256, changedSha256: data.changed!.artifact.sha256, changedResult, result, events, genuineAsync: true, viewerDenied: denied, deniedIngress, cancellationSchedules, generationDenied: revoked, casOneWinner: true, workerBoundaryBudgets, invalidRevisionResults, invalidRevisionHostFrames, fullResultBytes, escapedJsonBytes, escapedConflictKind: failure?.kind, forcedStopMs, isolationB: bOwner.snapshot.source, cleanup };
  } finally { await Promise.all(sessions.map(s => s.dispose())); owners.forEach(o => o.dispose()); }
}
interface SemanticVector {
  id: string;
  write: boolean;
  beforeActivate: "none" | "revoke" | "replace-generation";
  outcome: "allowed" | "denied" | "revoked";
  revision: string;
  source: string;
}

function semanticOptions(input: Awaited<ReturnType<typeof inputs>>[string], owner: DocumentOwner, grant: DocumentGrant, surface: Surface) {
  return { workerUrl: new URL("./worker.js", location.href), componentBytes: decode(input.bytes),
    translation: { plan: input.translation.plan, adapters: new Map(input.translation.adapters.map(([key, bytes]) => [key, new Uint8Array(bytes)])) } as never,
    artifact: input.artifact, document: { owner, grant }, surface };
}

function semanticCatalog(root: HTMLElement) {
  const dom = createDomSurface({ root });
  const surface: Surface = {
    render(frame) {
      if (!['button', 'text'].includes(frame.root.type) || frame.root.children?.length) throw new TypeError("Outside reviewed button/text catalog");
      return dom.render(frame);
    },
    nextEvent: () => dom.nextEvent(),
    dispose: () => dom.dispose(),
  };
  return { dom, surface };
}

function semanticCleanup(owner: DocumentOwner, dom: ReturnType<typeof createDomSurface>, session?: PolyengineSession) {
  const cleanup = { session: session?.inspect(), surface: dom.inspect(), document: owner.inspect() };
  const s = cleanup.session, d = cleanup.surface, o = cleanup.document;
  assert(!s || (s.closed && s.workers === 0 && s.pendingHostCalls === 0 && s.pendingGuestCalls === 0), "Semantic worker did not drain");
  assert(d.closed && d.listeners === 0 && d.pendingEventReads === 0 && d.pendingFrames === 0, "Semantic surface did not drain");
  assert(o.closed && o.liveGrants === 0 && o.pendingOperations === 0, "Semantic document owner did not drain");
  return cleanup;
}

type EntryResult = { result: string } | { error: unknown };
const semanticRun = (session: PolyengineSession): Promise<EntryResult> => session.run().then(result => ({ result }), error => ({ error }));
let activeSemantic: { vector: SemanticVector; owner: DocumentOwner; grant: DocumentGrant; dom: ReturnType<typeof createDomSurface>; session: PolyengineSession; run: Promise<EntryResult> } | undefined;
async function semanticStart(id: string) {
  const input = (await inputs()).semantic!, root = document.querySelector<HTMLElement>("#semantic")!;
  const vectors = await (await fetch("./semantic-vectors.json")).json() as { schemaVersion: number; initialSource: string; vectors: SemanticVector[] };
  const vector = vectors.vectors.find(v => v.id === id);
  if (vectors.schemaVersion !== 1 || !vector || activeSemantic) throw new Error(`Invalid semantic vector start: ${id}`);
  const owner = createDocumentOwner({ source: vectors.initialSource, authorize: p => p === "author" });
  const grant = owner.issue({ principal: "author", read: true, write: vector.write });
  const { dom, surface } = semanticCatalog(root);
  try {
    let catalogRejected = false;
    try { await surface.render({ revision: 0, root: h("input", { key: "not-reviewed" }) }); }
    catch (error) { catalogRejected = error instanceof TypeError && error.message === "Outside reviewed button/text catalog"; }
    assert(catalogRejected && root.childElementCount === 0 && dom.frame === undefined, "Unreviewed input reached presentation");
    const session = await createPolyengineSession(semanticOptions(input, owner, grant, surface));
    activeSemantic = { vector, owner, grant, dom, session, run: semanticRun(session) };
    return { sha256: input.artifact.sha256, vectorId: id, unreviewedDomSupportedInputRejected: true };
  } catch (error) { surface.dispose(); owner.dispose(); throw error; }
}

function semanticBeforeActivate() {
  const { vector, owner, grant, dom } = activeSemantic!;
  assert(dom.frame?.revision === 0, "Semantic activation requires the reviewed frame");
  switch (vector.beforeActivate) {
    case "none": break;
    case "revoke": owner.revoke(grant); break;
    case "replace-generation": owner.advanceGeneration(); break;
    default: throw new Error(`Unknown semantic vector transition: ${vector.beforeActivate}`);
  }
}

async function semanticFinish() {
  const { vector, owner, dom, session, run } = activeSemantic!;
  let observation;
  try {
    const call = await run;
    if ("error" in call && !(call.error instanceof DocumentOperationError)) throw call.error;
    const outcome = "result" in call ? "allowed" : (call.error as DocumentOperationError).failure.kind;
    const { revision, source } = owner.snapshot;
    assert(outcome === vector.outcome && revision === vector.revision && source === vector.source, `Semantic vector mismatch ${vector.id}: ${outcome}/${revision}/${source}`);
    const text = document.querySelector("#semantic")?.textContent;
    if ("result" in call) {
      assert(call.result === `revision=${revision};source=${source}` && dom.frame?.revision === 1 && text === source, "Allowed operation did not present committed source");
    } else {
      assert(dom.frame?.revision === 0 && text === "Replace document", "Denied operation presented a result frame");
    }
    if (vector.beforeActivate === "replace-generation") {
      const fresh = owner.issue({ principal: "author", read: true, write: true });
      const updated = await owner.write(fresh, revision, "fresh generation", new AbortController().signal);
      assert(updated.revision === "1", "Replacement grant could not write");
    }
    observation = { outcome, revision, source, text, result: "result" in call ? call.result : String(call.error) };
  } finally {
    activeSemantic = undefined;
    try { await session.dispose(); } finally { owner.dispose(); }
  }
  return { ...observation, cleanup: semanticCleanup(owner, dom, session) };
}

async function semanticTeardownChecks() {
  const input = (await inputs()).semantic!, root = document.querySelector<HTMLElement>("#semantic")!;
  let entered!: () => void, release!: () => void;
  const pendingWrite = new Promise<void>(resolve => { entered = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const owner = createDocumentOwner({ source: "hello world", authorize: p => p === "author",
    beforeOperation: async operation => { if (operation === "write") { entered(); await barrier; } } });
  const { dom, surface } = semanticCatalog(root);
  const session = await createPolyengineSession(semanticOptions(input, owner, owner.issue({ principal: "author", read: true, write: true }), surface));
  const run = semanticRun(session);
  try {
    for (let n = 0; n < 200 && dom.frame?.revision !== 0; n++) await sleep(5);
    assert(dom.frame?.revision === 0, "Pending-write fixture did not render");
    dom.event({ revision: 0, sequence: 1, key: "replace", type: "activate" });
    await Promise.race([pendingWrite, run.then(() => { throw new Error("Entry settled before pending write"); })]);
    assert(owner.inspect().pendingOperations === 1, "Trusted write was not held");
    let disposed = false;
    const disposing = session.dispose().then(() => { disposed = true; });
    await sleep(0);
    assert(!disposed && dom.inspect().closed, "Disposal must close the surface before joining the write");
    release();
    await disposing;
    assert("error" in await run, "Disposed entry succeeded");
    assert(owner.snapshot.revision === "0" && owner.snapshot.source === "hello world" && root.childElementCount === 0, "Cancelled write or render had a late effect");
  } finally {
    release();
    try { await session.dispose(); } finally { owner.dispose(); }
  }
  const cleanup = semanticCleanup(owner, dom, session);

  const failedOwner = createDocumentOwner({ source: "hello world", authorize: p => p === "author" });
  const failed = semanticCatalog(root);
  const options = semanticOptions(input, failedOwner, failedOwner.issue({ principal: "author", read: true, write: true }), failed.surface);
  let startupError: unknown;
  try {
    const unexpected = await createPolyengineSession({ ...options, artifact: { ...options.artifact, sha256: "0".repeat(64) } });
    await unexpected.dispose();
  } catch (error) { startupError = error; }
  finally { failedOwner.dispose(); }
  assert(startupError instanceof Error && startupError.message.includes("Component artifact hash mismatch"), "Startup did not reject the incorrect digest");
  assert(failedOwner.snapshot.revision === "0" && root.childElementCount === 0, "Failed startup had an effect");
  return { joinedPendingWrite: true, noLateMutation: true, cleanup, badDigestStartupFailed: true, failedStartup: semanticCleanup(failedOwner, failed.dom) };
}
async function engineConformance() {
  const data = await inputs(), worker = new Worker(new URL("./conformance-worker.js", location.href), { type: "module" });
  let timer: ReturnType<typeof setTimeout>;
  try { return await new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error("Test-only engine conformance timed out")), 5000); worker.onerror = e => { e.preventDefault(); reject(new Error(e.message)); }; worker.onmessage = e => e.data.fatal ? reject(new Error(e.data.fatal)) : resolve(e.data.results); worker.postMessage({ lifecycle: data.lifecycle, budget: data.budget }); }); }
  finally { clearTimeout(timer!); worker.terminate(); }
}
async function liveReadoutChecks() {
  const root = document.querySelector<HTMLElement>("#dom-checks")!;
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

async function viewportInputChecks() {
  const container = document.querySelector<HTMLElement>("#dom-checks")!;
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

    // Escape releases active capture deterministically.
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", key: "Escape" }));
    assert(!sessionA.keyboardCaptured && sessionA.inspect().listeners === 0, "Escape must release capture and listeners");

    // Mode switch releases capture deterministically.
    sessionA.startKeyboardCapture();
    sessionA.setMode("idle");
    assert(!sessionA.keyboardCaptured && sessionA.inspect().listeners === 0, "Mode switch must release capture");

    // Scope abort disposes A while B remains independent.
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

async function awaitedRestartChecks() {
  const container = document.querySelector<HTMLElement>("#dom-checks")!;
  container.replaceChildren();
  const mount = document.createElement("div");
  mount.id = "restart-root";
  container.append(mount);
  const trace: string[] = [];
  let seq = 0;

  const kit = browser();
  const plugin = semanticDom({ key: "dom", root: "#restart-root" });
  const ref = (specifier: string, name: string) => ({ specifier, export: name, sha256: "0".repeat(64) });
  const restartPlan: ResolvedHostPlan = {
    schemaVersion: 1,
    protocolVersion: 1,
    planId: "restart-fixture",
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
    container.replaceChildren();
  }
}

api.acceptance = { engineConformance, boot, count: () => count, stop: async () => { await runtime.dispose(); const snapshot = runtime.host.inspect(); return { state: snapshot.state, scopes: snapshot.scopes.length, providers: snapshot.providers.length, services: snapshot.services.length }; }, domChecks, rangeStart, rangeEvent, rangeStop, liveReadoutChecks, viewportInputChecks, awaitedRestartChecks, componentChecks, semanticStart, semanticBeforeActivate, semanticFinish, semanticTeardownChecks };
