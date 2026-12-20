/** Offline source sketches. Digests identify the UTF-8 snippets, never Wasm binaries. */
export type ComponentStatus = "Implemented" | "Coming Soon" | "Registry";

export interface CatalogComponent {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly witWorld: string;
  readonly sha256: string;
  readonly status: ComponentStatus;
  readonly summary: string;
  readonly capabilities: readonly string[];
  readonly source: string;
  readonly origin?: "static" | "cloud";
  readonly reviewBlocked?: boolean;
}

export const STATIC_CATALOG: readonly CatalogComponent[] = [
  {
    id: "loop-notes-editor",
    name: "loop-notes-editor",
    version: "0.1.0",
    witWorld: "loop:document-tool/documents@0.1.0",
    sha256: "5704aa43b10be4596ff9345230ba526c81760627cf23e5f65599ba29da375445",
    status: "Implemented",
    summary: "Portable structured notes editor backed by capability-gated document storage.",
    capabilities: [
      "loop:document-tool/documents",
      "loop:ui/surface",
    ],
    source: [
      "// loop-notes-editor · loop:document-tool/documents@0.1.0",
      "export async function run(scope, capabilities) {",
      "  const docs = await scope.acquire(capabilities.documents);",
      "  const doc = await docs.value.open('scratch-note.md');",
      "  return { status: 'ok', bytes: doc.content.length, title: doc.title };",
      "}",
    ].join("\n"),
    origin: "static",
  },
  {
    id: "loop-semantic-counter",
    name: "loop-semantic-counter",
    version: "0.1.0",
    witWorld: "loopkit:ui/surfaces@0.1.0",
    sha256: "30f2b072f9e712f88073e75b0c8f37a300130afb4c3a508c32c0eb7877a3b17e",
    status: "Implemented",
    summary: "Renderer-independent semantic counter emitting keyed UiFrame updates.",
    capabilities: [
      "loopkit:ui/surfaces",
    ],
    source: [
      "// loop-semantic-counter · loopkit:ui/surfaces@0.1.0",
      "export function renderFrame(count) {",
      "  return {",
      "    revision: count,",
      "    root: { key: 'counter', type: 'metric', text: String(count) }",
      "  };",
      "}",
    ].join("\n"),
    origin: "static",
  },
  {
    id: "loop-pure-validator",
    name: "loop-pure-validator",
    version: "0.1.0",
    witWorld: "loop:pure/invoke-v1@0.1.0",
    sha256: "7082ee7765014f83b7f7de72129e9fd557a07b40a5354aeff3aaaa0377f1a7f8",
    status: "Implemented",
    summary: "Zero-ambient-authority pure schema validator executing in a sealed invocation.",
    capabilities: [
      "loop:pure/invoke-v1",
    ],
    source: [
      "// loop-pure-validator · loop:pure/invoke-v1@0.1.0",
      "export function validate(payload) {",
      "  if (!payload || typeof payload.id !== 'string') {",
      "    return { valid: false, reason: 'E_INVALID_PAYLOAD' };",
      "  }",
      "  return { valid: true, id: payload.id };",
      "}",
    ].join("\n"),
    origin: "static",
  },
  {
    id: "loop-captp-relay-vat",
    name: "loop-captp-relay-vat",
    version: "0.1.0",
    witWorld: "polymorph:iroh/endpoint@0.1.0",
    sha256: "98ed1a23e70fe4efece27a06539fad7a2e7a0c4cc1c3c80599e4f7187a44b914",
    status: "Coming Soon",
    summary: "Distributed CapTP vat relay over Iroh QUIC endpoints (planned; not yet active in browser).",
    capabilities: [
      "polymorph:iroh/endpoint",
      "loop:net/relay",
    ],
    source: [
      "// loop-captp-relay-vat · polymorph:iroh/endpoint@0.1.0 (Coming Soon)",
      "export async function connectRelay(endpoint) {",
      "  throw new Error('E_NOT_IMPLEMENTED: Iroh CapTP relay is Coming Soon');",
      "}",
    ].join("\n"),
    origin: "static",
  },
  {
    id: "loop-cloud-truth-sync",
    name: "loop-cloud-truth-sync",
    version: "0.1.0",
    witWorld: "loop:meta-graph/truth-store@0.1.0",
    sha256: "29d239096bf2c547873e47fe23f939d15a5fef5720300f61fe2efc4d1e551974",
    status: "Implemented",
    summary: "Content-addressed meta-graph truth-store synchronizer with explicit lease disposal.",
    capabilities: [
      "loop:meta-graph/truth-store",
      "loop:crypto/sha256",
    ],
    source: [
      "// loop-cloud-truth-sync · loop:meta-graph/truth-store@0.1.0",
      "export async function syncTruth(scope, truthStore, digest) {",
      "  const store = await scope.acquire(truthStore);",
      "  return store.value.verifyDigest(digest);",
      "}",
    ].join("\n"),
    origin: "static",
  },
] as const;

const SHA256_RE = /^[a-f0-9]{64}$/;

/** Merge live Loop Cloud components into the static catalog without losing offline entries. */
export function mergeCatalogComponents(
  staticItems: readonly CatalogComponent[],
  livePayload: unknown,
): CatalogComponent[] {
  const merged = new Map<string, CatalogComponent>();
  for (const item of staticItems) {
    merged.set(item.id, item);
  }
  if (!Array.isArray(livePayload)) {
    return [...merged.values()];
  }
  for (const raw of livePayload) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : undefined;
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id;
    const witWorld = typeof rec.witWorld === "string" && rec.witWorld.trim() ? rec.witWorld.trim() : undefined;
    if (!id || !name || !witWorld) continue;
    const sha256 =
      typeof rec.sha256 === "string" && SHA256_RE.test(rec.sha256.trim())
        ? rec.sha256.trim()
        : (merged.get(id)?.sha256 ?? "0".repeat(64));
    const status: ComponentStatus = rec.status === "Coming Soon" ? "Coming Soon" : "Implemented";
    const capabilities = Array.isArray(rec.capabilities)
      ? rec.capabilities.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
      : (merged.get(id)?.capabilities ?? []);
    const source =
      typeof rec.source === "string" && rec.source.length > 0
        ? rec.source
        : (merged.get(id)?.source ?? `// ${name} · ${witWorld}\nexport function run() { return { ok: true }; }`);
    merged.set(id, {
      id,
      name,
      version: typeof rec.version === "string" && rec.version.trim() ? rec.version.trim() : "0.1.0",
      witWorld,
      sha256,
      status,
      summary: typeof rec.summary === "string" ? rec.summary : "Live Loop Cloud component.",
      capabilities,
      source,
      origin: "cloud",
    });
  }
  return [...merged.values()];
}
