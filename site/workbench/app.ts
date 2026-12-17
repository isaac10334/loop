/**
 * Loop Cloud Component Marketplace / Explorer (LK-65) + Interactive Dev Playground (LK-22)
 * driven by @loop-kit/capabilities, @loop-kit/host, @loop-kit/ui, and @loop-kit/host-browser.
 */
import { defineCapability, type Capability } from "@loop-kit/capabilities";
import { createHost, type Host, type Scope } from "@loop-kit/host";
import { h, type UiEvent, type UiFrame, type UiNode } from "@loop-kit/ui";
import { createDomSurface, type DomSurface } from "@loop-kit/host-browser";
import {
  STATIC_CATALOG,
  type CatalogComponent,
} from "./catalog.js";
import { connection } from "./connection.js";
import { RegistryError, type Release } from "./registry.js";

type WorkbenchTab = "marketplace" | "playground";

interface LiveArtifact {
  readonly generation: number;
  readonly name: string;
  readonly source: string;
  readonly capabilities: readonly string[];
  readonly sha256: string;
  readonly activatedAt: string;
}

interface DraftBuild {
  readonly source: string;
  readonly capabilities: readonly string[];
  readonly sha256: string;
  readonly sourceDiff: readonly string[];
  readonly capabilityDiff: readonly string[];
  readonly isolationNote: string;
  readonly draftScopeId: string;
  readonly substitutedProviders: readonly string[];
}

interface PreviewReceipt {
  readonly ok: boolean;
  readonly mode: "cloud" | "local-sandbox" | "denied" | "coming-soon";
  readonly code: string;
  readonly summary: string;
  readonly details: string;
}

interface WorkbenchState {
  activeTab: WorkbenchTab;
  cloudStatus: string;
  cloudConnected: boolean;
  searchQuery: string;
  catalog: CatalogComponent[];
  selectedId: string;
  /** Per-component capability approval map: componentId -> Record<capId, boolean> */
  approvals: Record<string, Record<string, boolean>>;
  previewReceipt: PreviewReceipt | null;
  // Tab 2: Dev Playground (LK-22)
  draftName: string;
  draftSource: string;
  draftCapabilities: string[];
  newCapInput: string;
  capInputError: string | null;
  draftBuild: DraftBuild | null;
  liveArtifact: LiveArtifact;
  rollbackStack: LiveArtifact[];
  playgroundStatus: string;
}

const CAPABILITY_ID_RE = /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)+$/;

function sanitizeKey(raw: string): string {
  return raw.replace(/[^\w:./-]/g, "_").slice(0, 80) || "item";
}

function clipText(raw: string, max = 3800): string {
  if (raw.length <= max) return raw;
  return raw.slice(0, max - 18) + "\n… [truncated]";
}

/** Pure-JS SHA-256 fallback when crypto.subtle is unavailable (e.g. non-secure origin). */
function sha256Sync(ascii: string): string {
  const bytes = new TextEncoder().encode(ascii);
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let i = 0; i < paddedLen; i += 64) {
    for (let t = 0; t < 16; t++) w[t] = view.getUint32(i + t * 4, false);
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15]!, 7) ^ rotr(w[t - 15]!, 18) ^ (w[t - 15]! >>> 3);
      const s1 = rotr(w[t - 2]!, 17) ^ rotr(w[t - 2]!, 19) ^ (w[t - 2]! >>> 10);
      w[t] = (w[t - 16]! + s0 + w[t - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hVal] = H;
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(e!, 6) ^ rotr(e!, 11) ^ rotr(e!, 25);
      const ch = (e! & f!) ^ (~e! & g!);
      const temp1 = (hVal! + S1 + ch + K[t]! + w[t]!) >>> 0;
      const S0 = rotr(a!, 2) ^ rotr(a!, 13) ^ rotr(a!, 22);
      const maj = (a! & b!) ^ (a! & c!) ^ (b! & c!);
      const temp2 = (S0 + maj) >>> 0;
      hVal = g;
      g = f;
      f = e;
      e = (d! + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0]! + a!) >>> 0;
    H[1] = (H[1]! + b!) >>> 0;
    H[2] = (H[2]! + c!) >>> 0;
    H[3] = (H[3]! + d!) >>> 0;
    H[4] = (H[4]! + e!) >>> 0;
    H[5] = (H[5]! + f!) >>> 0;
    H[6] = (H[6]! + g!) >>> 0;
    H[7] = (H[7]! + hVal!) >>> 0;
  }
  return Array.from(H, (v) => v.toString(16).padStart(8, "0")).join("");
}

async function computeSha256(text: string): Promise<string> {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (subtle) {
      const buf = await subtle.digest("SHA-256", new TextEncoder().encode(text));
      return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
    }
  } catch {
    // Fall back to deterministic sync SHA-256 below.
  }
  return sha256Sync(text);
}

function computeLineDiff(before: string, after: string): string[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? 1 + dp[i + 1]![j + 1]! : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push(`  ${a[i]}`);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push(`- ${a[i]}`);
      i++;
    } else {
      out.push(`+ ${b[j]}`);
      j++;
    }
  }
  while (i < m) {
    out.push(`- ${a[i]}`);
    i++;
  }
  while (j < n) {
    out.push(`+ ${b[j]}`);
    j++;
  }
  return out;
}

function computeCapabilityDiff(before: readonly string[], after: readonly string[]): string[] {
  const prev = new Set(before);
  const next = new Set(after);
  const lines: string[] = [];
  for (const cap of before) {
    if (!next.has(cap)) lines.push(`- ${cap}`);
  }
  for (const cap of after) {
    if (!prev.has(cap)) lines.push(`+ ${cap}`);
    else lines.push(`  ${cap}`);
  }
  return lines.length ? lines : ["  (none)"];
}

function makeSafeCapability(id: string): Capability<{ readonly id: string; readonly execute: (input: string) => string }> {
  const validId = CAPABILITY_ID_RE.test(id) ? id : `loop:custom/${sanitizeKey(id).replace(/[^a-z0-9-]/g, "-")}`;
  return defineCapability({ id: validId, version: "0.1.0" });
}

async function runLocalSandboxPreview(
  comp: CatalogComponent,
  approvedMap: Record<string, boolean>,
): Promise<PreviewReceipt> {
  const denied = comp.capabilities.filter((cap) => !approvedMap[cap]);
  if (denied.length > 0) {
    return {
      ok: false,
      mode: "denied",
      code: "E_CAPABILITY_DENIED",
      summary: `Fail-closed: ${denied.length} required capability(s) denied`,
      details: `E_CAPABILITY_DENIED: Refusing to instantiate ${comp.name}@${comp.version}.\nDenied capabilities:\n${denied.map((c) => `- ${c}`).join("\n")}`,
    };
  }
  if (comp.status === "Coming Soon") {
    return {
      ok: false,
      mode: "coming-soon",
      code: "E_NOT_IMPLEMENTED",
      summary: `${comp.name} is marked Coming Soon (LK-53)`,
      details: `${comp.witWorld} transport is not yet available in the browser sandbox.`,
    };
  }

  const host = createHost();
  const scope = host.scope({ name: `sandbox:${comp.id}@${comp.version}` });
  try {
    const acquired: string[] = [];
    for (const capId of comp.capabilities) {
      const cap = makeSafeCapability(capId);
      host.provide(cap, {
        create: () => ({
          id: capId,
          execute: (input: string) => `[sandbox:${capId}] ok(${input})`,
        }),
      });
      const handle = await scope.acquire(cap);
      acquired.push(handle.value.execute(comp.id));
    }
    return {
      ok: true,
      mode: "local-sandbox",
      code: "OFFLINE GRANT CHECK",
      summary: `Simulated ${acquired.length} grant(s). No Component ran.`,
      details: [
        `Component: ${comp.name}@${comp.version}`,
        `WIT World: ${comp.witWorld}`,
        `SHA-256: ${comp.sha256}`,
        `Host Scope: ${scope.id}`,
        `Grants: ${comp.capabilities.join(", ") || "(none)"}`,
        `Output: ${acquired.join(" | ") || "pure-ok"}`,
      ].join("\n"),
    };
  } finally {
    await scope.revoke("preview-complete");
    await host.dispose("preview-complete");
  }
}

async function runIsolatedDraftPreview(
  source: string,
  capabilities: readonly string[],
): Promise<{ readonly scopeId: string; readonly substituted: readonly string[] }> {
  const draftHost = createHost();
  const draftScope = draftHost.scope({ name: "playground-draft-isolated" });
  const substituted: string[] = [];
  try {
    for (const capId of capabilities) {
      const cap = makeSafeCapability(capId);
      draftHost.provide(
        cap,
        {
          create: (ctx) => ({
            id: capId,
            execute: () => `draft-provider(${ctx.serviceId ?? "default"})`,
          }),
        },
        { serviceId: "draft-substituted" },
      );
      const handle = await draftScope.acquire(cap, { serviceId: "draft-substituted" });
      substituted.push(`${capId} -> ${handle.value.execute(source.slice(0, 16))}`);
    }
    return { scopeId: draftScope.id, substituted };
  } finally {
    await draftScope.revoke("draft-build-complete");
    await draftHost.dispose("draft-build-complete");
  }
}

function injectWorkbenchStyles(doc: Document): void {
  if (doc.getElementById("loop-workbench-styles")) return;
  const style = doc.createElement("style");
  style.id = "loop-workbench-styles";
  style.textContent = `
.loop-workbench {
  font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
  color: #e6edf3;
  background: #0d1117;
  border: 1px solid #30363d;
  border-radius: 12px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.loop-workbench [data-layout="column"] {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.loop-workbench [data-layout="row"] {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.loop-workbench button {
  background: #21262d;
  color: #e6edf3;
  border: 1px solid #30363d;
  border-radius: 6px;
  padding: 6px 12px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.loop-workbench button:hover:not(:disabled) {
  background: #30363d;
  border-color: #8b949e;
}
.loop-workbench button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.loop-workbench input[type="text"] {
  background: #010409;
  color: #e6edf3;
  border: 1px solid #30363d;
  border-radius: 6px;
  padding: 6px 10px;
  font-size: 13px;
  min-width: 220px;
}
.loop-workbench ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.loop-workbench li {
  background: #161b22;
  border: 1px solid #30363d;
  border-radius: 8px;
  padding: 10px 12px;
  cursor: pointer;
  font-size: 13px;
}
.loop-workbench li:hover {
  border-color: #58a6ff;
}
.loop-workbench output {
  display: inline-block;
  background: #161b22;
  border: 1px solid #30363d;
  border-radius: 6px;
  padding: 4px 10px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  color: #79c0ff;
}
.loop-workbench span[data-loop-key*="diff"],
.loop-workbench span[data-loop-key*="receipt"],
.loop-workbench span[data-loop-key*="source"] {
  white-space: pre-wrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  background: #010409;
  border: 1px solid #30363d;
  border-radius: 6px;
  padding: 8px 10px;
  display: block;
}
.loop-workbench-editor {
  width: 100%;
  min-height: 150px;
  box-sizing: border-box;
  background: #010409;
  color: #e6edf3;
  border: 1px solid #30363d;
  border-radius: 8px;
  padding: 10px 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12.5px;
  line-height: 1.45;
  resize: vertical;
}
.loop-workbench-editor-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.loop-workbench-editor-label {
  font-size: 12px;
  color: #8b949e;
  font-weight: 600;
}
`;
  doc.head?.append(style);
}

export interface WorkbenchHandle {
  dispose(): Promise<void>;
}

/**
 * Mount the interactive Loop Cloud Component Marketplace (LK-65) + Dev Playground (LK-22)
 * into `container`, powered by @loop-kit/host, @loop-kit/ui, and @loop-kit/host-browser.
 */
export async function mountWorkbench(container: HTMLElement): Promise<WorkbenchHandle> {
  const doc = container.ownerDocument;
  injectWorkbenchStyles(doc);
  container.classList.add("loop-workbench");
  container.innerHTML = "";

  const surfaceHostEl = doc.createElement("div");
  const editorWrapEl = doc.createElement("div");
  editorWrapEl.className = "loop-workbench-editor-wrap";
  const editorLabelEl = doc.createElement("label");
  editorLabelEl.className = "loop-workbench-editor-label";
  editorLabelEl.textContent = "Playground Source (TypeScript / WIT Component)";
  const editorTextarea = doc.createElement("textarea");
  editorTextarea.className = "loop-workbench-editor";
  editorTextarea.setAttribute("aria-label", "Playground Source");
  editorWrapEl.append(editorLabelEl, editorTextarea);
  container.append(surfaceHostEl, editorWrapEl);

  const initialComp = STATIC_CATALOG[0]!;
  const initialApprovals: Record<string, Record<string, boolean>> = {};
  for (const comp of STATIC_CATALOG) {
    initialApprovals[comp.id] = Object.fromEntries(comp.capabilities.map((c) => [c, true]));
  }

  const state: WorkbenchState = {
    activeTab: "marketplace",
    cloudStatus: "Offline examples · not a live registry",
    cloudConnected: false,
    searchQuery: "",
    catalog: [...STATIC_CATALOG],
    selectedId: initialComp.id,
    approvals: initialApprovals,
    previewReceipt: null,
    draftName: initialComp.name,
    draftSource: initialComp.source,
    draftCapabilities: [...initialComp.capabilities],
    newCapInput: "",
    capInputError: null,
    draftBuild: null,
    liveArtifact: {
      generation: 1,
      name: initialComp.name,
      source: initialComp.source,
      capabilities: [...initialComp.capabilities],
      sha256: initialComp.sha256,
      activatedAt: "initial-seed",
    },
    rollbackStack: [],
    playgroundStatus: "Live generation #1 active. Edit source or capabilities, then run Checked Build & Diff.",
  };

  // Live host & scope representing the active generation in Tab 2
  const workbenchHost: Host = createHost();
  const workbenchScope: Scope = workbenchHost.scope({ name: "loop-workbench" });
  let liveGenScope: Scope = workbenchScope.scope({ name: "live-gen-1" });

  const syncLiveHostProviders = async (artifact: LiveArtifact) => {
    await liveGenScope.revoke("generation-replaced");
    liveGenScope = workbenchScope.scope({ name: `live-gen-${artifact.generation}` });
  };

  const controller = new AbortController();
  const surface: DomSurface = createDomSurface({
    root: surfaceHostEl,
    signal: controller.signal,
  });

  let revision = 0;
  const listKeyToCompId = new Map<string, string>();

  // Leave headroom under Loop UI's 512-node frame budget for grant controls.
  const pageSize = 30;
  let firstRow = 0;
  const reset = (rows: CatalogComponent[], status: string) => {
    firstRow = 0;
    state.catalog = rows;
    state.selectedId = rows[0]?.id ?? "";
    state.approvals = {};
    state.cloudStatus = status;
    state.cloudConnected = false;
    state.previewReceipt = null;
    state.searchQuery = "";
  };
  const controls = connection(doc, controller.signal, () => {
    if (state.cloudConnected) {
      reset([], "Credentials changed. Reconnect to load releases.");
      render();
    }
  });
  container.prepend(controls.root);
  let busy = false;
  const perform = async (action: () => Promise<void>, writing = false) => {
    if (busy || controller.signal.aborted) return;
    busy = true;
    surfaceHostEl.inert = true;
    controls.setBusy(true);
    state.previewReceipt = null;
    state.cloudStatus = "Contacting registry…";
    try {
      render();
      await action();
    } catch (error) {
      const message = error instanceof RegistryError ? error.message : "Offline or unreachable. No live result.";
      controls.clear();
      reset([], writing ? `${message} Check the destination before retrying the write.` : message);
    } finally {
      busy = false;
      surfaceHostEl.inert = false;
      controls.setBusy(false);
      if (!controller.signal.aborted) render();
    }
  };
  const reload = async (created?: Release, operation?: string) => {
    const client = controls.client!;
    const rows = await client.list();
    if (created && !rows.some(r => r.id === created.id && r.sha256 === created.sha256)) {
      throw new RegistryError("Write returned, but the new release was not found in the catalog.");
    }
    reset(rows, `${operation ?? "Connected"} · ${client.origin} · ${rows.length} live releases`);
    state.cloudConnected = true;
    if (created) {
      firstRow = Math.floor(rows.findIndex(r => r.id === created.id) / pageSize) * pageSize;
      state.selectedId = created.id;
    }
  };
  controls.publish.addEventListener("click", () => {
    void perform(async () => reload(await controls.publishFile(), "Published"), true);
  }, { signal: controller.signal });

  // Only a committed, complete detail panel may authorize review actions.
  let reviewSelection: CatalogComponent | undefined;
  const renderMarketplace = (mode: "full" | "compact" | "blocked"): boolean => {
    const q = state.searchQuery.trim().toLowerCase();
    const filtered = state.catalog.filter(
      (c) =>
        !q ||
        c.name.toLowerCase().includes(q) ||
        c.witWorld.toLowerCase().includes(q),
    );
    const visible = filtered.slice(firstRow, firstRow + pageSize);
    const selected = visible.find(c => c.id === state.selectedId);
    const blocked = mode === "blocked" || selected?.reviewBlocked;
    const compApprovals = selected ? state.approvals[selected.id] ?? {} : {};

    listKeyToCompId.clear();
    const listItems: UiNode[] = visible.map((comp, idx) => {
      const itemKey = `comp-${idx}-${sanitizeKey(comp.id)}`;
      listKeyToCompId.set(itemKey, comp.id);
      const isSelected = comp.id === selected?.id;
      const prefix = isSelected ? "▶ " : "";
      if (mode !== "full") {
        return h("text", { key: itemKey, text: `${prefix}${clipText(comp.name, 80)} · ${comp.id}` });
      }
      const capsLabel = comp.reviewBlocked ? "review unavailable" : comp.capabilities.length ? comp.capabilities.join(", ") : "none";
      return h("text", {
        key: itemKey,
        text: clipText(`${prefix}${comp.name}@${comp.version} [${comp.status}] · ${comp.witWorld} · sha256:${comp.sha256.slice(0, 12)}… · caps: ${capsLabel}`, 500),
      });
    });

    const capControls: UiNode[] = (blocked ? [] : selected?.capabilities ?? []).map((capId, idx) => {
      const approved = compApprovals[capId] === true;
      const safeIdx = `${idx}-${sanitizeKey(capId).slice(0, 32)}`;
      return h(
        "row",
        { key: `cap-row-${safeIdx}` },
        h("text", {
          key: `cap-name-${safeIdx}`,
          text: `${capId}: ${approved ? "APPROVED" : "DENIED"}`,
        }),
        h("button", {
          key: `cap-toggle-${safeIdx}`,
          label: `${approved ? "Deny" : "Approve"} ${capId}`,
          text: approved ? "Deny" : "Approve",
          tone: approved ? "danger" : "accent",
        }),
      );
    });

    const tab = h(
      "column",
      { key: "marketplace-tab" },
      h(
        "row",
        { key: "cloud-bar" },
        h("button", {
          key: "connect-cloud-btn",
          label: state.cloudConnected ? "Refresh releases" : "Connect Live Cloud",
          text: state.cloudConnected ? "Refresh releases" : "Connect Live Cloud",
          tone: "accent",
        }),
        h("button", { key: "offline-btn", label: "Disconnect and use examples", text: "Use offline examples" }),
        h("metric", {
          key: "cloud-status-metric",
          label: "Cloud connection status",
          text: clipText(state.cloudStatus),
        }),
      ),
      h(
        "row",
        { key: "search-bar" },
        h("input", {
          key: "search-input",
          label: "Filter by component name or WIT world",
          value: state.searchQuery,
        }),
        h("metric", {
          key: "catalog-count-metric",
          label: "Matching components",
          text: filtered.length > pageSize
            ? `${firstRow + 1}–${firstRow + visible.length} of ${filtered.length} matches`
            : `${filtered.length} / ${state.catalog.length} shown`,
        }),
        ...(firstRow > 0 ? [h("button", { key: "page-prev", label: "Previous releases", text: "Previous releases" })] : []),
        ...(firstRow + pageSize < filtered.length ? [h("button", { key: "page-next", label: "Next releases", text: "Next releases" })] : []),
      ),
      h(
        "list",
        { key: "component-list", label: "Loop Cloud Components" },
        ...(listItems.length
          ? listItems
          : [h("text", { key: "empty-list", text: "No components match your filter." })]),
      ),
      ...(selected && blocked ? [h("text", {
        key: "review-blocked",
        text: mode === "blocked"
          ? `Release ${selected.id} cannot be reviewed. The complete review exceeds the display budget.`
          : `Release ${selected.id} cannot be reviewed. Check grant count, duplicate or ambiguous IDs, and label limits.`,
      })] : selected ? [h(
        "column",
        { key: "detail-panel" },
        h("text", {
          key: "detail-header",
          text: `Selected: ${selected.name}@${selected.version} (${selected.status}) — ${selected.summary}`,
        }),
        h("text", {
          key: "detail-wit",
          text: `WIT World: ${selected.witWorld} · Origin: ${selected.origin ?? "static"}`,
        }),
        h("text", {
          key: "detail-sha",
          text: `Full SHA-256: ${selected.sha256}`,
        }),
        h("column", { key: "cap-policy-box" }, ...capControls),
        h(
          "row",
          { key: "detail-actions" },
          h("button", {
            key: "run-preview-btn",
            label: selected.origin === "cloud" ? "Run Sandboxed Preview" : "Simulate grant check",
            text: selected.origin === "cloud" ? "Run Sandboxed Preview" : "Simulate grant check",
            tone: "accent",
          }),
          ...(selected.origin === "cloud" ? [
            h("button", { key: "fetch-btn", label: "Fetch and verify bytes", text: "Fetch and verify bytes" }),
            ...(controls.client?.authenticated ? [h("button", {
              key: "fork-registry-btn", label: "Fork to registry", text: "Fork to registry",
            })] : []),
          ] : [h("button", {
            key: "fork-playground-btn", label: "Fork in Playground", text: "Fork in Playground",
          })]),
        ),
        ...(state.previewReceipt
          ? [
              h("metric", {
                key: "preview-receipt-badge",
                label: "Preview result code",
                text: clipText(`${state.previewReceipt.code} — ${state.previewReceipt.summary}`),
                tone: state.previewReceipt.ok ? "accent" : "danger",
              }),
              h("text", {
                key: "preview-receipt-details",
                text: clipText(state.previewReceipt.details),
              }),
            ]
          : []),
      )] : []),
    );
    if (!commit(tab)) return false;
    reviewSelection = blocked ? undefined : selected;
    return true;
  };

  const buildPlaygroundTab = (): UiNode => {
    const capRows: UiNode[] = state.draftCapabilities.map((capId, idx) =>
      h(
        "row",
        { key: `pg-cap-row-${idx}` },
        h("text", { key: `pg-cap-label-${idx}`, text: capId }),
        h("button", {
          key: `pg-cap-remove-${idx}`,
          label: `Remove capability ${capId}`,
          text: "Remove",
          tone: "danger",
        }),
      ),
    );

    return h(
      "column",
      { key: "playground-tab" },
      h(
        "row",
        { key: "pg-live-metrics" },
        h("metric", {
          key: "pg-live-gen",
          label: "Live generation",
          text: `Gen #${state.liveArtifact.generation} (${state.liveArtifact.name})`,
        }),
        h("metric", {
          key: "pg-live-sha",
          label: "Live SHA-256",
          text: `live sha256:${state.liveArtifact.sha256.slice(0, 16)}…`,
        }),
        h("metric", {
          key: "pg-rollback-depth",
          label: "Rollback history depth",
          text: `Rollback stack: ${state.rollbackStack.length}`,
        }),
      ),
      h("text", {
        key: "pg-status-text",
        text: state.playgroundStatus,
      }),
      h(
        "row",
        { key: "pg-cap-add-row" },
        h("input", {
          key: "pg-cap-input",
          label: "Add capability grant (e.g. loop:time/clock)",
          value: state.newCapInput,
        }),
        h("button", {
          key: "pg-cap-add-btn",
          label: "Add Capability",
          text: "Add Capability",
        }),
      ),
      ...(state.capInputError
        ? [h("text", { key: "pg-cap-error", text: state.capInputError, tone: "danger" })]
        : []),
      h("column", { key: "pg-cap-list" }, ...capRows),
      h(
        "row",
        { key: "pg-actions" },
        h("button", {
          key: "pg-build-diff-btn",
          label: "Checked Build & Diff",
          text: "Checked Build & Diff",
          tone: "accent",
        }),
        h("button", {
          key: "pg-activate-btn",
          label: "Activate Draft",
          text: "Activate Draft",
          disabled: !state.draftBuild,
        }),
        h("button", {
          key: "pg-rollback-btn",
          label: "Rollback Previous",
          text: "Rollback Previous",
          disabled: state.rollbackStack.length === 0,
          tone: "danger",
        }),
      ),
      ...(state.draftBuild
        ? [
            h("metric", {
              key: "pg-draft-isolation",
              label: "Draft isolation status",
              text: `${state.draftBuild.isolationNote} · draft sha256:${state.draftBuild.sha256.slice(0, 16)}…`,
              tone: "accent",
            }),
            h("text", {
              key: "pg-draft-cap-diff",
              text: clipText(
                `Capability Diff vs Gen #${state.liveArtifact.generation}:\n${state.draftBuild.capabilityDiff.join("\n")}`,
              ),
            }),
            h("text", {
              key: "pg-draft-source-diff",
              text: clipText(
                `Source Diff vs Gen #${state.liveArtifact.generation}:\n${state.draftBuild.sourceDiff.join("\n")}`,
              ),
            }),
            h("text", {
              key: "pg-draft-providers",
              text: clipText(
                `Isolated Draft Scope (${state.draftBuild.draftScopeId}) substituted providers:\n${state.draftBuild.substitutedProviders.join("\n") || "(none)"}`,
              ),
            }),
          ]
        : []),
    );
  };

  const encoder = new TextEncoder();
  const commit = (tab: UiNode): boolean => {
    const frame: UiFrame = {
      revision,
      root: h(
        "column",
        { key: "workbench-root" },
        h(
          "row",
          { key: "tab-bar" },
          h("button", {
            key: "tab-marketplace",
            label: "Component Marketplace (LK-65)",
            text:
              state.activeTab === "marketplace"
                ? "● Component Marketplace (LK-65)"
                : "Component Marketplace (LK-65)",
            tone: state.activeTab === "marketplace" ? "accent" : "default",
          }),
          h("button", {
            key: "tab-playground",
            label: "Dev Playground (LK-22)",
            text:
              state.activeTab === "playground"
                ? "● Dev Playground (LK-22)"
                : "Dev Playground (LK-22)",
            tone: state.activeTab === "playground" ? "accent" : "default",
          }),
        ),
        tab,
      ),
    };
    // Count the actual wire frame, including JSON escapes, keys and accessible labels.
    if (encoder.encode(JSON.stringify(frame)).byteLength > 64 * 1024) return false;
    try {
      // DomSurface validates and commits synchronously. Its promise only waits for paint.
      void surface.render(frame);
    } catch (error) {
      if (error instanceof TypeError) return false; // Other semantic limits (nodes, text).
      throw error;
    }
    revision++;
    return true;
  };

  const render = () => {
    if (controller.signal.aborted) return;
    controls.root.hidden = state.activeTab !== "marketplace";
    editorWrapEl.style.display = state.activeTab === "playground" ? "flex" : "none";
    if (editorTextarea.value !== state.draftSource) {
      editorTextarea.value = state.draftSource;
    }
    reviewSelection = undefined;
    if (state.activeTab === "marketplace") {
      // Shrink list summaries first. Never shorten a permission or omit a grant
      // while leaving the selected release actionable.
      if (renderMarketplace("full") || renderMarketplace("compact") || renderMarketplace("blocked")) return;
    } else if (commit(buildPlaygroundTab())) return;
    commit(h("column", { key: "display-limit" },
      h("text", { key: "display-error", text: "This view exceeds the display budget." }),
      h("button", { key: "offline-btn", label: "Disconnect and use examples", text: "Use offline examples" }),
    ));
  };

  editorTextarea.addEventListener("input", () => {
    state.draftSource = editorTextarea.value;
  }, { signal: controller.signal });

  const handleEvent = async (event: UiEvent) => {
    if (busy || controller.signal.aborted) return;
    if (event.key === "tab-marketplace") {
      state.activeTab = "marketplace";
      render();
      return;
    }
    if (event.key === "tab-playground") {
      state.activeTab = "playground";
      render();
      return;
    }

    // Tab 1 events
    if (event.key === "offline-btn") {
      state.activeTab = "marketplace";
      controls.clear();
      reset([...STATIC_CATALOG], "Offline examples · not a live registry");
      state.approvals = initialApprovals;
      render();
      return;
    }
    if (event.key === "connect-cloud-btn") {
      await perform(async () => {
        if (!state.cloudConnected) controls.connect();
        await reload();
      });
      return;
    }
    if (event.key === "search-input" && typeof event.value === "string") {
      firstRow = 0;
      state.searchQuery = event.value;
      render();
      return;
    }
    if (event.key === "page-prev" || event.key === "page-next") {
      firstRow = Math.max(0, firstRow + (event.key === "page-next" ? pageSize : -pageSize));
      state.selectedId = "";
      state.previewReceipt = null;
      render();
      return;
    }
    if (event.key === "component-list" && event.type === "select" && typeof event.value === "string") {
      const nextId = listKeyToCompId.get(event.value);
      if (nextId) {
        state.selectedId = nextId;
        state.previewReceipt = null;
      }
      render();
      return;
    }
    if (event.key.startsWith("cap-toggle-")) {
      const selected = reviewSelection;
      if (!selected) return;
      const idxStr = event.key.slice("cap-toggle-".length).split("-")[0];
      const idx = Number(idxStr);
      const capId = selected.capabilities[idx];
      if (capId) {
        const map = state.approvals[selected.id] ?? (state.approvals[selected.id] = Object.create(null));
        map[capId] = !(map[capId] ?? false);
        state.previewReceipt = null;
      }
      render();
      return;
    }
    if (["run-preview-btn", "fork-registry-btn", "fetch-btn"].includes(event.key)) {
      const selected = reviewSelection;
      if (!selected || selected.reviewBlocked) return;
      const approvals = state.approvals[selected.id] ?? {};
      if (selected.origin !== "cloud") {
        if (event.key === "run-preview-btn") {
          state.previewReceipt = await runLocalSandboxPreview(selected, approvals);
          render();
        }
        return;
      }
      const client = controls.client;
      if (!state.cloudConnected || !client) return;
      await perform(async () => {
        if (event.key === "fork-registry-btn") {
          await reload(await client.fork(selected, ...controls.target()), "Forked");
        } else if (event.key === "fetch-btn") {
          const size = await client.verify(selected);
          state.cloudStatus = `Verified ${size} bytes · SHA-256 ${selected.sha256}`;
        } else {
          const grants = selected.capabilities.filter(c => approvals[c] === true);
          state.previewReceipt = { mode: "cloud", ...await client.preview(selected, grants) };
          state.cloudStatus = `Connected · ${client.origin}`;
        }
      }, event.key === "fork-registry-btn");
      return;
    }
    if (event.key === "fork-playground-btn") {
      const selected = reviewSelection;
      if (!selected || selected.origin === "cloud") return;
      const compApprovals = state.approvals[selected.id] ?? {};
      const grantedCaps = selected.capabilities.filter((c) => compApprovals[c] !== false);
      state.draftName = `${selected.name}-fork`;
      state.draftSource = selected.source;
      state.draftCapabilities = [...grantedCaps];
      state.draftBuild = null;
      state.capInputError = null;
      state.activeTab = "playground";
      state.playgroundStatus = `Forked ${selected.name}@${selected.version} into Playground. Live Gen #${state.liveArtifact.generation} untouched.`;
      render();
      return;
    }

    // Tab 2 events
    if (event.key === "pg-cap-input" && typeof event.value === "string") {
      state.newCapInput = event.value.trim();
      state.capInputError = null;
      render();
      return;
    }
    if (event.key === "pg-cap-add-btn") {
      const candidate = state.newCapInput.trim();
      if (!CAPABILITY_ID_RE.test(candidate)) {
        state.capInputError = "Expected namespaced capability ID like loop:time/clock";
      } else if (!state.draftCapabilities.includes(candidate)) {
        state.draftCapabilities = [...state.draftCapabilities, candidate];
        state.newCapInput = "";
        state.capInputError = null;
      }
      render();
      return;
    }
    if (event.key.startsWith("pg-cap-remove-")) {
      const idx = Number(event.key.slice("pg-cap-remove-".length));
      if (Number.isInteger(idx) && idx >= 0 && idx < state.draftCapabilities.length) {
        state.draftCapabilities = state.draftCapabilities.filter((_, i) => i !== idx);
      }
      render();
      return;
    }
    if (event.key === "pg-build-diff-btn") {
      const sha256 = await computeSha256(state.draftSource);
      const sourceDiff = computeLineDiff(state.liveArtifact.source, state.draftSource);
      const capabilityDiff = computeCapabilityDiff(
        state.liveArtifact.capabilities,
        state.draftCapabilities,
      );
      const isolated = await runIsolatedDraftPreview(state.draftSource, state.draftCapabilities);
      state.draftBuild = {
        source: state.draftSource,
        capabilities: [...state.draftCapabilities],
        sha256,
        sourceDiff,
        capabilityDiff,
        isolationNote: "Draft isolated: live state untouched",
        draftScopeId: isolated.scopeId,
        substitutedProviders: isolated.substituted,
      };
      state.playgroundStatus = `Checked build ready (${sha256.slice(0, 12)}…). Draft isolated: live state untouched.`;
      render();
      return;
    }
    if (event.key === "pg-activate-btn" && state.draftBuild) {
      state.rollbackStack = [...state.rollbackStack, state.liveArtifact];
      const nextArtifact: LiveArtifact = {
        generation: state.liveArtifact.generation + 1,
        name: state.draftName,
        source: state.draftBuild.source,
        capabilities: [...state.draftBuild.capabilities],
        sha256: state.draftBuild.sha256,
        activatedAt: new Date().toISOString(),
      };
      state.liveArtifact = nextArtifact;
      state.draftBuild = null;
      await syncLiveHostProviders(nextArtifact);
      state.playgroundStatus = `Activated Gen #${nextArtifact.generation} (${nextArtifact.sha256.slice(0, 12)}…). Previous generation saved for rollback.`;
      render();
      return;
    }
    if (event.key === "pg-rollback-btn" && state.rollbackStack.length > 0) {
      const prev = state.rollbackStack[state.rollbackStack.length - 1]!;
      state.rollbackStack = state.rollbackStack.slice(0, -1);
      const restored: LiveArtifact = {
        ...prev,
        generation: state.liveArtifact.generation + 1,
      };
      state.liveArtifact = restored;
      state.draftName = restored.name;
      state.draftSource = restored.source;
      state.draftCapabilities = [...restored.capabilities];
      state.draftBuild = null;
      await syncLiveHostProviders(restored);
      state.playgroundStatus = `Rolled back to Gen #${prev.generation} artifact (now active as Gen #${restored.generation}, sha256:${restored.sha256.slice(0, 12)}…) without rebuilding.`;
      render();
    }
  };

  render();

  void (async () => {
    while (!controller.signal.aborted) {
      const event = await surface.nextEvent();
      if (!event) break;
      await handleEvent(event);
    }
  })();

  const handle: WorkbenchHandle = {
    async dispose() {
      // Abort clears credentials, cancels fetches and closes the event reader
      // synchronously, before the browser can freeze this document.
      controller.abort("workbench-disposed");
      reviewSelection = undefined;
      surface.dispose();
      controls.root.remove();
      surfaceHostEl.remove();
      editorWrapEl.remove();
      await workbenchScope.revoke("workbench-disposed");
      await workbenchHost.dispose("workbench-disposed");
    },
  };
  doc.defaultView?.addEventListener("pagehide", () => void handle.dispose(), { once: true, signal: controller.signal });
  return handle;
}

// Auto-mount when #loop-workbench-root is present in the browser DOM.
if (typeof document !== "undefined") {
  const tryAutoMount = () => {
    const root = document.getElementById("loop-workbench-root");
    if (root) {
      void mountWorkbench(root);
    }
  };
  // A bfcache restore does not fire DOMContentLoaded. Start a new offline
  // workbench; never restore the previous client, approvals or write form.
  window.addEventListener("pageshow", event => {
    if (event.persisted) tryAutoMount();
  });
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", tryAutoMount, { once: true });
  } else {
    tryAutoMount();
  }
}
