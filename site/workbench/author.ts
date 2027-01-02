/** Local capability sketches and the generation editor. Never compile or evaluate input. */
import { mountControl } from '../appearance/control.js';
import { defineCapability, type Capability } from "@loop-kit/capabilities";
import { createHost } from "@loop-kit/host";
import { h, type UiEvent } from '@loop-kit/ui';
import { type CatalogComponent } from './catalog.js';
import { local, type Listing } from './gallery.js';
import { button, clipText, column, panel, row, text } from './surface.js';

interface PreviewReceipt {
  readonly ok: boolean;
  readonly mode: "cloud" | "local-sandbox" | "denied" | "coming-soon";
  readonly code: string;
  readonly summary: string;
  readonly details: string;
}

const CAPABILITY_ID_RE = /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)+$/;

function sanitizeKey(raw: string): string {
  return raw.replace(/[^\w:./-]/g, "_").slice(0, 80) || "item";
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
  if (m * n > 500000) return ['Too many lines for a full diff.'];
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

export async function runLocalSandboxPreview(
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
      summary: `${comp.name} is marked Coming Soon`,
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
    await draftScope.revoke("draft-check-complete");
    await draftHost.dispose("draft-check-complete");
  }
}

interface Generation {
  number: number;
  source: string;
  capabilities: readonly string[];
  sha256: string;
}

/** Only the check acquires providers. Generations are local copies of text and
 * requests, not live code, registry records or reusable capability handles. */
export function mountAuthor(container: HTMLElement, signal: AbortSignal,
  item: Listing = local.find(i => i.kind === 'Sketch')!, back?: () => void) {
  const seed = item.component!;
  const doc = container.ownerDocument;
  const win = doc.defaultView!;
  const heading = panel(doc, signal, event => { if (event.key === 'pg-back') back?.(); });
  heading.commit(column('desk-heading',
    ...(back ? [button('pg-back', '← Back to sketch')] : []),
    row('desk-title', text(`art:local:${item.key}`, ''), column('desk-name',
      text('desk-mode', 'Playground  /  Source desk'), text('desk-sketch', item.title),
      text('desk-id', `${seed.name}@${seed.version}`))),
    text('desk-intro', 'Edit the text or change a request. Check compares your draft with the active copy and tries substitute providers. No syntax check, compilation or code execution.')));
  heading.find('desk-sketch')!.setAttribute('role', 'heading');
  heading.find('desk-sketch')!.setAttribute('aria-level', back ? '2' : '3');
  const label = doc.createElement('label');
  label.className = 'market-editor';
  label.textContent = 'Draft source';
  const editor = doc.createElement('textarea');
  editor.setAttribute('aria-label', 'Playground Source');
  editor.maxLength = 16000;
  editor.autocomplete = 'off';
  editor.spellcheck = false;
  editor.value = seed.source;
  label.append(editor);
  const view = panel(doc, signal, handleEvent);
  view.root.className = 'market-draft';
  const next = doc.createElement('a');
  next.href = `${container.closest<HTMLElement>('[data-root]')?.dataset.root ?? '../'}docs/quickstart.html`;
  next.textContent = 'Build a working example with the CLI →';
  next.target = '_blank';
  next.rel = 'noopener';
  container.classList.add('market-desk');
  const source = doc.createElement('div');
  source.append(label);
  container.append(heading.root, source, view.root, next);
  const baseSize = parseFloat(win.getComputedStyle(editor).fontSize);
  mountControl(source, signal, {
    host: 'site', scope: 'source-zoom', label: 'Text zoom', unit: '%', min: 75, max: 200, value: 100,
    show(value) { editor.style.fontSize = value === 100 ? '' : baseSize * value / 100 + 'px'; },
  });

  let active: Generation = { number: 1, source: seed.source, capabilities: seed.capabilities, sha256: seed.sha256 };
  const history: Generation[] = [];
  let requests = [...active.capabilities];
  let candidate = '', error = '';
  let check: { copy: Generation; source: string; capabilities: string; providers: string } | undefined;
  let checking = false, edits = 0;
  let status = 'Try adding loop:time/clock. Check the difference before you activate a new copy.';
  const changed = () => editor.value !== active.source || JSON.stringify(requests) !== JSON.stringify(active.capabilities);
  const hasWork = () => changed() || history.length > 0 || !!(view.find('pg-cap-input') as HTMLInputElement)?.value;
  win.addEventListener('beforeunload', event => {
    if (hasWork()) { event.preventDefault(); event.returnValue = true; }
  }, { signal });

  function render() {
    if (signal.aborted) return;
    const previous = history.at(-1);
    const capRows = requests.map((id, i) => row(`pg-cap-row-${i}`, text(`pg-cap-label-${i}`, id),
      button(`pg-cap-remove-${i}`, 'Remove', `Remove capability ${id}`, checking)));
    const controls = column('pg-requests', text('pg-request-heading', `Requested access · ${requests.length}`),
      text('pg-request-note', 'A request grants nothing. Only stand-ins answer here.'),
      ...capRows,
      row('pg-cap-add-row', h('input', { key: 'pg-cap-input', label: 'Capability ID', value: candidate, disabled: checking }),
        button('pg-cap-add-btn', 'Add request', 'Add request', checking)),
      ...(error ? [text('pg-cap-error', error)] : []));
    const state = column('pg-state',
      row('pg-live-metrics', text('pg-live-gen', `Active #${active.number}`),
        text('pg-live-sha', `Source SHA-256 · ${active.sha256.slice(0, 12)}…`),
        text('pg-rollback-depth', previous ? `Previous #${previous.number}` : 'No previous copy')),
      text('pg-status-text', status),
      row('pg-actions', button('pg-build-diff-btn', checking ? 'Checking…' : 'Check & compare'),
        button('pg-activate-btn', 'Activate draft', undefined, !check || checking),
        button('pg-rollback-btn', 'Roll back', undefined, !previous || checking)),
      text('pg-lifetime', 'This page only. Drafts and history disappear when you leave or reload.'));
    const comparison = check ? [column('pg-comparison',
      text('pg-draft-isolation', `Compared with #${active.number} · Draft SHA-256 ${check.copy.sha256.slice(0, 12)}…`),
      text('pg-draft-source-diff', clipText(`Source\n${check.source}`, 2100)),
      text('pg-draft-cap-diff', clipText(`Requests\n${check.capabilities}`, 2100)),
      text('pg-draft-providers', clipText(check.providers, 2100)))] : [];
    const focus = container.ownerDocument.activeElement;
    view.commit(column('playground-tab', controls, state, ...comparison));
    // An activate/rollback may disable its own retained node. Keep keyboard
    // users in the same action row, without stealing focus from the editor.
    view.find('pg-build-diff-btn')!.setAttribute('aria-disabled',String(checking));
    if (focus instanceof HTMLButtonElement && focus.disabled && view.root.contains(focus)) {
      view.find(history.length ? 'pg-rollback-btn' : 'pg-build-diff-btn')?.focus();
    }
    const input = view.find('pg-cap-input')!;
    input.setAttribute('placeholder', 'loop:time/clock');
    input.setAttribute('maxlength', '160');
    input.setAttribute('autocomplete', 'off');
    view.find('pg-status-text')!.setAttribute('role', 'status');
    view.find('pg-cap-error')?.setAttribute('role', 'alert');
  }

  function invalidate() {
    edits++;
    check = undefined;
    status = changed() ? `Draft changed. Check it against #${active.number} before activating.` : `Draft matches active copy #${active.number}.`;
    render();
  }
  editor.addEventListener('input', invalidate, { signal });

  async function compare() {
    check = undefined;
    const source = editor.value;
    if (!source.trim() || source.split('\n').length > 500 || source.length > editor.maxLength) {
      status = 'Enter nonblank source, up to 500 lines and 16,000 characters. The active copy is unchanged.';
      render();
      return;
    }
    checking = true;
    const revision = edits;
    status = `Checking requests in a separate Loop scope. #${active.number} stays active.`;
    render();
    try {
      const sha256 = await computeSha256(source);
      if (signal.aborted || revision !== edits) return;
      const isolated = await runIsolatedDraftPreview(source, requests);
      if (signal.aborted || revision !== edits) return;
      const count = isolated.substituted.length;
      check = {
        copy: { number: active.number + 1, source, capabilities: [...requests], sha256 },
        source: source === active.source ? 'Unchanged' : computeLineDiff(active.source, source).join('\n'),
        capabilities: computeCapabilityDiff(active.capabilities, requests).join('\n'),
        providers: `Isolated scope ${isolated.scopeId} · released\n${isolated.substituted.join('\n') || 'No providers requested.'}`,
      };
      status = `Checked ${count} substitute provider${count === 1 ? '' : 's'}. ${changed() ? 'Review changes below.' : 'No changes.'} Activate to copy text and requests into #${check.copy.number}.`;
    } catch {
      if (revision === edits) status = `Could not check these requests. #${active.number} stays active. Review the IDs and try again.`;
    } finally {
      checking = false;
      render();
    }
  }

  function handleEvent({ key, value }: UiEvent) {
    if (checking || signal.aborted) return;
    if (key === 'pg-cap-input' && typeof value === 'string') {
      candidate = value.trim();
      error = '';
    } else if (key === 'pg-cap-add-btn') {
      if (requests.includes(candidate)) error = 'Already requested.';
      else if (requests.length >= 32 || candidate.length > 160 || !CAPABILITY_ID_RE.test(candidate)) {
        error = 'Use up to 32 IDs like loop:time/clock, each at most 160 characters.';
      } else {
        requests.push(candidate);
        candidate = error = '';
        invalidate();
        return;
      }
    } else if (key.startsWith('pg-cap-remove-')) {
      requests.splice(Number(key.slice('pg-cap-remove-'.length)), 1);
      error = '';
      invalidate();
      view.find('pg-cap-input')?.focus();
      return;
    } else if (key === 'pg-build-diff-btn') {
      void compare();
      return;
    } else if (key === 'pg-activate-btn' && check) {
      history.push(active);
      active = check.copy;
      check = undefined;
      status = `Activated #${active.number} locally with ${requests.length} requests. Roll back to restore #${history.at(-1)!.number}. No code ran.`;
    } else if (key === 'pg-rollback-btn' && history.length) {
      if (changed() && !win.confirm('Roll back and discard your draft changes?')) return;
      const restored = history.pop()!;
      active = { ...restored, number: active.number + 1 };
      editor.value = active.source;
      requests = [...active.capabilities];
      check = undefined;
      status = `Rolled back to the text and requests from #${restored.number}. Now active as #${active.number}.`;
    }
    render();
  }
  render();
  return { hasWork };
}
