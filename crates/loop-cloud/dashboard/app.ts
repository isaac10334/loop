import { defineCapability } from "@loop-kit/capabilities";
import { createHost } from "@loop-kit/host";
import { createDomSurface } from "@loop-kit/host-browser";
import { h, type UiFrame, type UiNode } from "@loop-kit/ui";

// ---------------------------------------------------------------------------
// Wire & Domain Types (resilient to Loop Cloud v1 JSON field conventions)
// ---------------------------------------------------------------------------

export interface HealthStatus {
  readonly status: string;
  readonly db?: string;
  readonly metadata_db?: string;
  readonly blob?: string;
  readonly blob_store?: string;
  readonly version?: string;
  readonly [key: string]: unknown;
}

export interface OrgSummary {
  readonly id?: string;
  readonly slug?: string;
  readonly name?: string;
  readonly project?: string;
  readonly project_slug?: string;
}

export interface ComponentRecord {
  readonly name: string;
  readonly version: string;
  readonly digest: string;
  readonly wit_world?: string;
  readonly world?: string;
  readonly visibility?: string;
  readonly org?: string;
  readonly project?: string;
  readonly requested_capabilities?: readonly string[];
  readonly granted_capabilities?: readonly string[];
  readonly capabilities?: readonly string[];
  readonly grants?: readonly CapabilityGrantRecord[];
  readonly parent_digest?: string | null;
  readonly forked_from?: string | null;
  readonly lineage?: readonly LineageNode[];
  readonly ancestors?: readonly LineageNode[];
  readonly truth_events?: readonly TruthEventRecord[];
  readonly created_at?: string;
}

export interface CapabilityGrantRecord {
  readonly capability: string;
  readonly status?: string;
  readonly granted?: boolean;
  readonly reason?: string;
  readonly scope?: string;
}

export interface LineageNode {
  readonly digest: string;
  readonly name?: string;
  readonly version?: string;
  readonly org?: string;
  readonly created_at?: string;
  readonly event_type?: string;
}

export interface TruthEventRecord {
  readonly id?: string;
  readonly kind?: string;
  readonly event_type?: string;
  readonly digest?: string;
  readonly parent_digest?: string | null;
  readonly timestamp?: string;
  readonly actor?: string;
}

export interface PreviewResult {
  readonly ok?: boolean;
  readonly status?: string;
  readonly digest?: string;
  readonly output?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly fuel_used?: number;
  readonly memory_bytes?: number;
  readonly duration_ms?: number;
  readonly error?: string;
}

export interface BuildJobRecord {
  readonly id: string;
  readonly status: string;
  readonly lease_generation?: number;
  readonly leaseGeneration?: number;
  readonly idempotency_key?: string;
  readonly idempotencyKey?: string;
  readonly component_name?: string;
  readonly component_digest?: string;
  readonly logs?: readonly string[] | string;
  readonly created_at?: string;
  readonly updated_at?: string;
  readonly error?: string;
}

export interface ExportBundleResult {
  readonly checksum?: string;
  readonly sha256?: string;
  readonly exported_at?: string;
  readonly org?: string;
  readonly component_count?: number;
  readonly event_count?: number;
  readonly bundle: unknown;
  readonly rawJson: string;
}

export interface BootstrapOrgResult {
  readonly org?: OrgSummary;
  readonly project?: OrgSummary;
  readonly token?: string;
  readonly api_token?: string;
  readonly bearer_token?: string;
  readonly [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Loop Kit Capability: loop:cloud/client@0.1.0
// ---------------------------------------------------------------------------

export interface LoopCloudClientConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly org: string;
  readonly project: string;
}

export interface LoopCloudClient {
  getHealth(): Promise<HealthStatus>;
  bootstrapLocalOrg(
    config: LoopCloudClientConfig,
    orgName: string,
    projectName: string,
  ): Promise<BootstrapOrgResult>;
  listComponents(config: LoopCloudClientConfig): Promise<ComponentRecord[]>;
  getComponent(
    config: LoopCloudClientConfig,
    digest: string,
  ): Promise<ComponentRecord>;
  previewComponent(
    config: LoopCloudClientConfig,
    digest: string,
  ): Promise<PreviewResult>;
  listBuilds(config: LoopCloudClientConfig): Promise<BuildJobRecord[]>;
  cancelBuild(
    config: LoopCloudClientConfig,
    buildId: string,
  ): Promise<BuildJobRecord | { ok: boolean }>;
  exportOrgBundle(config: LoopCloudClientConfig): Promise<ExportBundleResult>;
  triggerDownload(filename: string, content: string): void;
}

export const LoopCloudClientCapability = defineCapability<LoopCloudClient>({
  id: "loop:cloud/client",
  version: "0.1.0",
  methods: [
    {
      name: "getHealth",
      input: { type: "object", additionalProperties: false },
      output: { type: "object" },
      effects: [{ operation: "net.fetch", resource: "/healthz" }],
    },
    {
      name: "bootstrapLocalOrg",
      input: { type: "object" },
      output: { type: "object" },
      effects: [{ operation: "net.fetch", resource: "/api/v1/orgs" }],
    },
    {
      name: "listComponents",
      input: { type: "object" },
      output: { type: "array" },
      effects: [{ operation: "net.fetch", resource: "/api/v1/components" }],
    },
    {
      name: "getComponent",
      input: { type: "object" },
      output: { type: "object" },
      effects: [{ operation: "net.fetch", resource: "/api/v1/components/:digest" }],
    },
    {
      name: "previewComponent",
      input: { type: "object" },
      output: { type: "object" },
      effects: [{ operation: "net.fetch", resource: "/api/v1/preview" }],
    },
    {
      name: "listBuilds",
      input: { type: "object" },
      output: { type: "array" },
      effects: [{ operation: "net.fetch", resource: "/api/v1/builds" }],
    },
    {
      name: "cancelBuild",
      input: { type: "object" },
      output: { type: "object" },
      effects: [{ operation: "net.fetch", resource: "/api/v1/builds/:id/cancel" }],
    },
    {
      name: "exportOrgBundle",
      input: { type: "object" },
      output: { type: "object" },
      effects: [{ operation: "net.fetch", resource: "/api/v1/export" }],
    },
  ],
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function clampText(value: unknown, max = 3600): string {
  const str = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "";
  if (str.length <= max) return str;
  return `${str.slice(0, max - 24)}\n... [truncated ${str.length - max + 24} chars]`;
}

function safeKeyPart(raw: string, maxLen = 40): string {
  const cleaned = raw.replace(/[^\w:./-]/g, "_");
  return cleaned.slice(0, maxLen) || "item";
}

function shortDigest(digest: string): string {
  if (!digest) return "unknown";
  const clean = digest.startsWith("sha256:") ? digest.slice(7) : digest;
  return `sha256:${clean.slice(0, 12)}…`;
}

async function computeSha256Hex(text: string): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const bytes = new TextEncoder().encode(text);
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return "unavailable-in-insecure-context";
}

function createHttpCloudClient(signal: AbortSignal): LoopCloudClient {
  async function requestJson<T>(
    config: LoopCloudClientConfig,
    path: string,
    init: RequestInit = {},
  ): Promise<T> {
    const headers = new Headers(init.headers);
    if (!headers.has("Accept")) headers.set("Accept", "application/json");
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    if (config.token.trim()) {
      headers.set("Authorization", `Bearer ${config.token.trim()}`);
    }
    if (config.org.trim()) {
      headers.set("X-Loop-Org", config.org.trim());
    }
    if (config.project.trim()) {
      headers.set("X-Loop-Project", config.project.trim());
    }

    const url = `${config.baseUrl.replace(/\/$/, "")}${path}`;
    const res = await fetch(url, {
      ...init,
      headers,
      signal,
    });

    const text = await res.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!res.ok) {
      const errMsg =
        parsed && typeof parsed === "object" && "error" in parsed
          ? String((parsed as { error: unknown }).error)
          : parsed && typeof parsed === "object" && "message" in parsed
            ? String((parsed as { message: unknown }).message)
            : text || `HTTP ${res.status} ${res.statusText}`;
      throw new Error(`${res.status}: ${errMsg}`);
    }

    return parsed as T;
  }

  return {
    async getHealth(): Promise<HealthStatus> {
      const res = await fetch("/healthz", {
        headers: { Accept: "application/json" },
        signal,
      });
      if (!res.ok) throw new Error(`Health check failed: HTTP ${res.status}`);
      return (await res.json()) as HealthStatus;
    },

    async bootstrapLocalOrg(config, orgName, projectName) {
      return requestJson<BootstrapOrgResult>(config, "/api/v1/orgs", {
        method: "POST",
        body: JSON.stringify({
          name: orgName,
          slug: orgName.toLowerCase().replace(/[^a-z0-9-]+/g, "-"),
          project: projectName,
          project_slug: projectName.toLowerCase().replace(/[^a-z0-9-]+/g, "-"),
        }),
      });
    },

    async listComponents(config) {
      const params = new URLSearchParams();
      if (config.org.trim()) params.set("org", config.org.trim());
      if (config.project.trim()) params.set("project", config.project.trim());
      const qs = params.toString();
      const data = await requestJson<ComponentRecord[] | { components?: ComponentRecord[]; items?: ComponentRecord[] }>(
        config,
        `/api/v1/components${qs ? `?${qs}` : ""}`,
      );
      if (Array.isArray(data)) return data;
      return data?.components ?? data?.items ?? [];
    },

    async getComponent(config, digest) {
      return requestJson<ComponentRecord>(
        config,
        `/api/v1/components/${encodeURIComponent(digest)}`,
      );
    },

    async previewComponent(config, digest) {
      return requestJson<PreviewResult>(config, "/api/v1/preview", {
        method: "POST",
        body: JSON.stringify({
          digest,
          component_digest: digest,
          org: config.org.trim() || undefined,
          project: config.project.trim() || undefined,
        }),
      });
    },

    async listBuilds(config) {
      const params = new URLSearchParams();
      if (config.org.trim()) params.set("org", config.org.trim());
      if (config.project.trim()) params.set("project", config.project.trim());
      const qs = params.toString();
      const data = await requestJson<BuildJobRecord[] | { builds?: BuildJobRecord[]; jobs?: BuildJobRecord[]; items?: BuildJobRecord[] }>(
        config,
        `/api/v1/builds${qs ? `?${qs}` : ""}`,
      );
      if (Array.isArray(data)) return data;
      return data?.builds ?? data?.jobs ?? data?.items ?? [];
    },

    async cancelBuild(config, buildId) {
      return requestJson<BuildJobRecord | { ok: boolean }>(
        config,
        `/api/v1/builds/${encodeURIComponent(buildId)}/cancel`,
        { method: "POST", body: JSON.stringify({}) },
      );
    },

    async exportOrgBundle(config) {
      const raw = await requestJson<Record<string, unknown>>(config, "/api/v1/export", {
        method: "POST",
        body: JSON.stringify({
          org: config.org.trim() || undefined,
          project: config.project.trim() || undefined,
        }),
      });
      const bundle = raw && typeof raw === "object" && "bundle" in raw ? raw.bundle : raw;
      const rawJson = JSON.stringify(bundle ?? raw, null, 2);
      const serverChecksum =
        (raw?.checksum as string | undefined) ??
        (raw?.sha256 as string | undefined);
      const checksum = serverChecksum || `sha256:${await computeSha256Hex(rawJson)}`;
      const components = Array.isArray((bundle as { components?: unknown[] })?.components)
        ? (bundle as { components: unknown[] }).components.length
        : undefined;
      const events = Array.isArray((bundle as { truth_events?: unknown[] })?.truth_events)
        ? (bundle as { truth_events: unknown[] }).truth_events.length
        : Array.isArray((bundle as { events?: unknown[] })?.events)
          ? (bundle as { events: unknown[] }).events.length
          : undefined;
      return {
        checksum,
        exported_at: (raw?.exported_at as string | undefined) ?? new Date().toISOString(),
        org: (raw?.org as string | undefined) ?? config.org,
        component_count: components,
        event_count: events,
        bundle: bundle ?? raw,
        rawJson,
      };
    },

    triggerDownload(filename, content) {
      const blob = new Blob([content], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.style.display = "none";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  };
}

// ---------------------------------------------------------------------------
// Dashboard State & Actions
// ---------------------------------------------------------------------------

type TabId = "components" | "grants" | "lineage" | "builds" | "export";

interface DashboardState {
  tab: TabId;
  token: string;
  org: string;
  project: string;
  knownOrgs: string[];
  busy: boolean;
  notice: string | null;
  error: string | null;

  health: HealthStatus | null;
  healthError: string | null;

  components: ComponentRecord[];
  selectedDigest: string | null;
  selectedDetail: ComponentRecord | null;
  previewResult: PreviewResult | null;

  builds: BuildJobRecord[];
  selectedBuildId: string | null;

  exportResult: ExportBundleResult | null;
}

const STORAGE_KEY = "loop.cloud.dashboard.v1";

function loadSavedConfig(): { token: string; org: string; project: string } {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<{
        token: string;
        org: string;
        project: string;
      }>;
      return {
        token: typeof parsed.token === "string" ? parsed.token : "",
        org: typeof parsed.org === "string" ? parsed.org : "local",
        project: typeof parsed.project === "string" ? parsed.project : "default",
      };
    }
  } catch {
    // Ignore storage access errors
  }
  return { token: "", org: "local", project: "default" };
}

function saveConfig(token: string, org: string, project: string): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ token, org, project }));
  } catch {
    // Ignore storage access errors
  }
}

// ---------------------------------------------------------------------------
// Semantic UI Tree Builder
// ---------------------------------------------------------------------------

function buildHeader(state: DashboardState): UiNode {
  const dbBackend =
    state.health?.db ?? state.health?.metadata_db ?? "sqlite";
  const blobBackend =
    state.health?.blob ?? state.health?.blob_store ?? "local-cas";
  const healthOk = state.health && !state.healthError;
  const statusText = state.healthError
    ? `OFFLINE (${clampText(state.healthError, 60)})`
    : state.health
      ? `${String(state.health.status ?? "OK").toUpperCase()} · DB:${dbBackend} · BLOB:${blobBackend}`
      : "CHECKING /healthz…";

  const orgOptions = Array.from(
    new Set([state.org || "local", ...state.knownOrgs]),
  ).map((o) => ({ value: o, label: o }));

  return h(
    "column",
    { key: "header:bar" },
    h(
      "row",
      { key: "header:top" },
      h(
        "row",
        { key: "header:brand" },
        h("text", { key: "header:title", text: "LOOP CLOUD" }),
        h("text", {
          key: "header:subtitle",
          text: "Capability-Safe Wasm Registry & Meta-Graph Control Plane",
          tone: "muted",
        }),
      ),
      h("metric", {
        key: healthOk ? "status:ok:health" : "status:err:health",
        label: "Loop Cloud Health Status",
        text: statusText,
        tone: healthOk ? "accent" : "danger",
      }),
    ),
    h(
      "row",
      { key: "header:controls" },
      h(
        "row",
        { key: "header:org-group" },
        h("text", { key: "lbl:org", text: "ORG", tone: "muted" }),
        h("select", {
          key: "input:org-select",
          label: "Organization",
          value: state.org || "local",
          options: orgOptions,
          disabled: state.busy,
        }),
        h("text", { key: "lbl:project", text: "PROJECT", tone: "muted" }),
        h("input", {
          key: "input:project",
          label: "Project Slug",
          value: state.project,
          disabled: state.busy,
        }),
      ),
      h(
        "row",
        { key: "header:auth-group" },
        h("text", { key: "lbl:token", text: "BEARER", tone: "muted" }),
        h("input", {
          key: "input:token",
          label: "Bearer Token",
          value: state.token,
          disabled: state.busy,
        }),
        h(
          "button",
          {
            key: "btn:connect",
            label: "Connect / Refresh",
            loading: state.busy,
            tone: "accent",
          },
          state.busy ? "Syncing…" : "Connect / Refresh",
        ),
        h(
          "button",
          {
            key: "btn:bootstrap-org",
            label: "Bootstrap Local Org",
            disabled: state.busy,
          },
          "Bootstrap Local Org",
        ),
      ),
    ),
    ...(state.error
      ? [
          h("text", {
            key: "banner:error",
            text: `ERROR: ${clampText(state.error, 400)}`,
            tone: "danger",
          }),
        ]
      : []),
    ...(state.notice
      ? [
          h("text", {
            key: "banner:notice",
            text: clampText(state.notice, 400),
            tone: "accent",
          }),
        ]
      : []),
  );
}

function buildTabBar(activeTab: TabId): UiNode {
  const tabs: readonly { id: TabId; label: string }[] = [
    { id: "components", label: "Components & WIT" },
    { id: "grants", label: "Capability Grants" },
    { id: "lineage", label: "Fork Lineage" },
    { id: "builds", label: "Build Jobs" },
    { id: "export", label: "Self-Host & Export" },
  ];

  return h(
    "row",
    { key: "tabs:bar" },
    ...tabs.map((t) =>
      h(
        "button",
        {
          key: `tabs:btn:${t.id}${activeTab === t.id ? ":active" : ""}`,
          label: t.label,
          tone: activeTab === t.id ? "accent" : "default",
        },
        t.label,
      ),
    ),
  );
}

function buildComponentsTab(state: DashboardState): UiNode {
  const selected =
    state.components.find((c) => c.digest === state.selectedDigest) ??
    state.selectedDetail ??
    state.components[0] ??
    null;

  const listItems = state.components.slice(0, 32).map((comp, idx) => {
    const key = `comp:row:${idx}:${safeKeyPart(comp.digest, 20)}`;
    const isSel = selected?.digest === comp.digest;
    const world = comp.wit_world ?? comp.world ?? "default-world";
    const vis = comp.visibility ?? "private";
    const caps =
      comp.requested_capabilities ?? comp.capabilities ?? [];

    return h(
      "row",
      {
        key,
        label: `${comp.name}@${comp.version}`,
        tone: isSel ? "accent" : "default",
      },
      h("text", {
        key: `${key}:name`,
        text: `${isSel ? "▶ " : ""}${comp.name}@${comp.version}`,
      }),
      h("text", {
        key: `${key}:world`,
        text: `WIT: ${world}`,
        tone: "muted",
      }),
      h("text", {
        key: `${key}:digest`,
        text: shortDigest(comp.digest),
        tone: "muted",
      }),
      h("text", {
        key: `${key}:vis`,
        text: vis.toUpperCase(),
      }),
      h("text", {
        key: `${key}:caps`,
        text: `${caps.length} cap(s)`,
        tone: "muted",
      }),
    );
  });

  const detailPanel = selected
    ? h(
        "column",
        { key: "panel:comp-detail" },
        h(
          "row",
          { key: "comp-detail:header" },
          h("text", {
            key: "comp-detail:title",
            text: `${selected.name}@${selected.version}`,
          }),
          h(
            "button",
            {
              key: "btn:preview-component",
              label: "Sandbox Preview",
              disabled: state.busy,
              tone: "accent",
            },
            "Sandbox Preview",
          ),
          h(
            "button",
            {
              key: "btn:inspect-lineage",
              label: "Inspect Lineage",
              disabled: state.busy,
            },
            "Inspect Lineage",
          ),
        ),
        h("text", {
          key: "comp-detail:digest",
          text: `SHA-256: ${selected.digest}`,
          tone: "muted",
        }),
        h("text", {
          key: "comp-detail:world",
          text: `WIT World: ${selected.wit_world ?? selected.world ?? "unspecified"} · Visibility: ${selected.visibility ?? "private"}`,
        }),
        h("text", {
          key: "comp-detail:caps",
          text: `Requested Capabilities: ${
            (selected.requested_capabilities ?? selected.capabilities ?? []).length
              ? (selected.requested_capabilities ?? selected.capabilities ?? []).join(", ")
              : "none (pure computation)"
          }`,
        }),
        ...(state.previewResult
          ? [
              h(
                "column",
                { key: "panel:preview-result" },
                h("text", {
                  key: "preview:title",
                  text: `SANDBOX PREVIEW RESULT (${state.previewResult.status ?? (state.previewResult.error ? "ERROR" : "OK")})`,
                  tone: state.previewResult.error ? "danger" : "accent",
                }),
                ...(state.previewResult.fuel_used !== undefined ||
                state.previewResult.duration_ms !== undefined
                  ? [
                      h("metric", {
                        key: "preview:metrics",
                        label: "Sandbox Metrics",
                        text: `Fuel: ${state.previewResult.fuel_used ?? "n/a"} · Mem: ${state.previewResult.memory_bytes ?? "n/a"} B · Time: ${state.previewResult.duration_ms ?? "n/a"} ms`,
                      }),
                    ]
                  : []),
                h("text", {
                  key: "preview:output",
                  text: clampText(
                    state.previewResult.error ??
                      state.previewResult.output ??
                      state.previewResult.stdout ??
                      state.previewResult,
                    2400,
                  ),
                }),
              ),
            ]
          : []),
      )
    : h(
        "column",
        { key: "panel:comp-empty" },
        h("text", {
          key: "comp-empty:msg",
          text: "No component selected. Connect with a Bearer token or bootstrap a local org to list components.",
          tone: "muted",
        }),
      );

  return h(
    "column",
    { key: "tab:components" },
    h(
      "row",
      { key: "comp:toolbar" },
      h("text", {
        key: "comp:count",
        text: `REGISTRY COMPONENTS (${state.components.length})`,
      }),
      h(
        "button",
        {
          key: "btn:refresh-components",
          label: "Refresh Components",
          disabled: state.busy,
        },
        "Refresh",
      ),
    ),
    ...(listItems.length
      ? [h("table", { key: "list:components", label: "Components" }, ...listItems)]
      : [
          h("text", {
            key: "comp:none",
            text: "No components found in this org/project.",
            tone: "muted",
          }),
        ]),
    detailPanel,
  );
}

function buildGrantsTab(state: DashboardState): UiNode {
  const comp =
    state.selectedDetail ??
    state.components.find((c) => c.digest === state.selectedDigest) ??
    state.components[0] ??
    null;

  if (!comp) {
    return h(
      "column",
      { key: "tab:grants" },
      h("text", {
        key: "grants:empty",
        text: "Select a component in the Components & WIT tab to inspect its requested vs granted capabilities.",
        tone: "muted",
      }),
    );
  }

  const requested = comp.requested_capabilities ?? comp.capabilities ?? [];
  const grantedSet = new Set(comp.granted_capabilities ?? []);
  const explicitGrants = new Map<string, CapabilityGrantRecord>();
  for (const g of comp.grants ?? []) {
    explicitGrants.set(g.capability, g);
  }

  const allCaps = Array.from(
    new Set([...requested, ...grantedSet, ...explicitGrants.keys()]),
  );

  const rows = allCaps.slice(0, 64).map((cap, idx) => {
    const record = explicitGrants.get(cap);
    const isRequested = requested.includes(cap);
    const isGranted =
      record?.granted ?? (record?.status === "granted" || grantedSet.has(cap));
    const statusLabel = isGranted
      ? "GRANTED"
      : record?.status?.toUpperCase() ?? "DENIED / UNGRANTED";

    return h(
      "row",
      {
        key: `grant:row:${idx}:${safeKeyPart(cap, 24)}`,
        tone: isGranted ? "accent" : "danger",
      },
      h("text", { key: `grant:cap:${idx}`, text: cap }),
      h("text", {
        key: `grant:req:${idx}`,
        text: isRequested ? "REQUESTED" : "HOST-INJECTED",
        tone: "muted",
      }),
      h("text", {
        key: `grant:status:${idx}`,
        text: statusLabel,
        tone: isGranted ? "accent" : "danger",
      }),
      ...(record?.reason
        ? [
            h("text", {
              key: `grant:reason:${idx}`,
              text: clampText(record.reason, 120),
              tone: "muted",
            }),
          ]
        : []),
    );
  });

  return h(
    "column",
    { key: "tab:grants" },
    h("text", {
      key: "grants:header",
      text: `CAPABILITY GRANTS · ${comp.name}@${comp.version} (${shortDigest(comp.digest)})`,
    }),
    h("text", {
      key: "grants:policy-note",
      text: "Zero ambient authority: guests receive only explicitly granted WIT imports.",
      tone: "muted",
    }),
    ...(rows.length
      ? [h("column", { key: "panel:grants-list" }, ...rows)]
      : [
          h("text", {
            key: "grants:none",
            text: "Component declares zero capability imports (pure Wasm component).",
            tone: "accent",
          }),
        ]),
  );
}

function buildLineageTab(state: DashboardState): UiNode {
  const comp =
    state.selectedDetail ??
    state.components.find((c) => c.digest === state.selectedDigest) ??
    state.components[0] ??
    null;

  if (!comp) {
    return h(
      "column",
      { key: "tab:lineage" },
      h("text", {
        key: "lineage:empty",
        text: "Select a component to inspect its Meta-Graph fork lineage.",
        tone: "muted",
      }),
    );
  }

  const parentDigest = comp.parent_digest ?? comp.forked_from ?? null;
  const chain = comp.lineage ?? comp.ancestors ?? [];
  const events = comp.truth_events ?? [];

  return h(
    "column",
    { key: "tab:lineage" },
    h(
      "row",
      { key: "lineage:header" },
      h("text", {
        key: "lineage:title",
        text: `FORK LINEAGE · ${comp.name}@${comp.version}`,
      }),
      h(
        "button",
        {
          key: "btn:fetch-lineage",
          label: "Fetch Component Lineage",
          disabled: state.busy,
        },
        "Refresh Lineage",
      ),
    ),
    h("text", {
      key: "lineage:head",
      text: `Head Digest: ${comp.digest}`,
    }),
    h(
      "row",
      { key: "lineage:parent-row" },
      h("text", {
        key: "lineage:parent",
        text: parentDigest
          ? `Forked From: ${parentDigest}`
          : "Root Component (no parent fork)",
        tone: parentDigest ? "accent" : "muted",
      }),
      ...(parentDigest
        ? [
            h(
              "button",
              {
                key: "btn:jump-parent",
                label: "Inspect Parent Digest",
                disabled: state.busy,
              },
              "Inspect Parent",
            ),
          ]
        : []),
    ),
    ...(chain.length
      ? [
          h(
            "column",
            { key: "panel:lineage-chain" },
            h("text", {
              key: "lineage-chain:title",
              text: `ANCESTRY CHAIN (${chain.length})`,
            }),
            ...chain.slice(0, 24).map((node, idx) =>
              h(
                "row",
                { key: `lineage:node:${idx}:${safeKeyPart(node.digest, 16)}` },
                h("text", {
                  key: `lineage:node:idx:${idx}`,
                  text: `#${idx + 1}`,
                  tone: "muted",
                }),
                h("text", {
                  key: `lineage:node:name:${idx}`,
                  text: node.name
                    ? `${node.name}${node.version ? `@${node.version}` : ""}`
                    : shortDigest(node.digest),
                }),
                h("text", {
                  key: `lineage:node:digest:${idx}`,
                  text: shortDigest(node.digest),
                  tone: "muted",
                }),
              ),
            ),
          ),
        ]
      : []),
    ...(events.length
      ? [
          h(
            "column",
            { key: "panel:truth-events" },
            h("text", {
              key: "truth-events:title",
              text: `META-GRAPH TRUTH LEDGER (${events.length})`,
            }),
            ...events.slice(0, 20).map((ev, idx) =>
              h(
                "row",
                { key: `truth:ev:${idx}` },
                h("text", {
                  key: `truth:kind:${idx}`,
                  text: (ev.kind ?? ev.event_type ?? "EVENT").toUpperCase(),
                  tone: "accent",
                }),
                h("text", {
                  key: `truth:digest:${idx}`,
                  text: ev.digest ? shortDigest(ev.digest) : "-",
                }),
                h("text", {
                  key: `truth:ts:${idx}`,
                  text: ev.timestamp ?? "",
                  tone: "muted",
                }),
              ),
            ),
          ),
        ]
      : []),
  );
}

function buildBuildsTab(state: DashboardState): UiNode {
  const terminalStatuses = new Set(["succeeded", "failed", "cancelled", "canceled"]);
  const selectedBuild =
    state.builds.find((b) => b.id === state.selectedBuildId) ??
    state.builds[0] ??
    null;

  const jobRows = state.builds.slice(0, 32).map((job, idx) => {
    const key = `build:row:${idx}:${safeKeyPart(job.id, 24)}`;
    const lease = job.lease_generation ?? job.leaseGeneration ?? 0;
    const idem = job.idempotency_key ?? job.idempotencyKey ?? "-";
    const isSel = selectedBuild?.id === job.id;
    const isTerminal = terminalStatuses.has(job.status.toLowerCase());

    return h(
      "row",
      {
        key,
        label: `Build ${job.id} (${job.status})`,
        tone:
          job.status === "failed"
            ? "danger"
            : job.status === "succeeded"
              ? "accent"
              : "default",
      },
      h("text", {
        key: `${key}:id`,
        text: `${isSel ? "▶ " : ""}${job.id}`,
      }),
      h("text", {
        key: `${key}:status`,
        text: job.status.toUpperCase(),
        tone: job.status === "failed" ? "danger" : "accent",
      }),
      h("text", {
        key: `${key}:lease`,
        text: `Lease #${lease}`,
        tone: "muted",
      }),
      h("text", {
        key: `${key}:idem`,
        text: `Idem: ${clampText(idem, 28)}`,
        tone: "muted",
      }),
      ...(!isTerminal
        ? [
            h(
              "button",
              {
                key: `btn:cancel-build:${safeKeyPart(job.id, 40)}`,
                label: `Cancel Build ${job.id}`,
                tone: "danger",
                disabled: state.busy,
              },
              "Cancel",
            ),
          ]
        : []),
    );
  });

  const logText = selectedBuild
    ? Array.isArray(selectedBuild.logs)
      ? selectedBuild.logs.join("\n")
      : selectedBuild.logs ?? selectedBuild.error ?? "(no build logs recorded)"
    : "";

  return h(
    "column",
    { key: "tab:builds" },
    h(
      "row",
      { key: "builds:toolbar" },
      h("text", {
        key: "builds:count",
        text: `CLOUD BUILD JOBS (${state.builds.length})`,
      }),
      h(
        "button",
        {
          key: "btn:refresh-builds",
          label: "Refresh Builds",
          disabled: state.busy,
        },
        "Refresh",
      ),
    ),
    ...(jobRows.length
      ? [h("table", { key: "list:builds", label: "Build Jobs" }, ...jobRows)]
      : [
          h("text", {
            key: "builds:none",
            text: "No build jobs found.",
            tone: "muted",
          }),
        ]),
    ...(selectedBuild
      ? [
          h(
            "column",
            { key: "panel:build-logs" },
            h("text", {
              key: "build-logs:title",
              text: `LOGS · ${selectedBuild.id} (${selectedBuild.status.toUpperCase()})`,
            }),
            h("text", {
              key: "build-logs:body",
              text: clampText(logText, 3200),
            }),
          ),
        ]
      : []),
  );
}

function buildExportTab(state: DashboardState): UiNode {
  return h(
    "column",
    { key: "tab:export" },
    h("text", {
      key: "export:title",
      text: "SELF-HOSTING & PORTABLE ORG BUNDLE EXPORT",
    }),
    h("text", {
      key: "export:desc",
      text: "Export all org components, Meta-Graph truth events, and capability metadata as a verifiable JSON bundle for migration to any self-hosted Loop Cloud instance.",
      tone: "muted",
    }),
    h(
      "row",
      { key: "export:actions" },
      h(
        "button",
        {
          key: "btn:export-bundle",
          label: "Export Org Bundle",
          loading: state.busy,
          tone: "accent",
        },
        state.busy ? "Exporting…" : "Export Org Bundle",
      ),
      ...(state.exportResult
        ? [
            h(
              "button",
              {
                key: "btn:download-bundle",
                label: "Download JSON Bundle",
              },
              "Download JSON",
            ),
          ]
        : []),
    ),
    ...(state.exportResult
      ? [
          h(
            "column",
            { key: "panel:export-result" },
            h("metric", {
              key: "export:checksum",
              label: "Bundle Checksum",
              text: `Checksum: ${state.exportResult.checksum ?? "n/a"}`,
              tone: "accent",
            }),
            h("text", {
              key: "export:meta",
              text: `Org: ${state.exportResult.org ?? state.org} · Exported: ${state.exportResult.exported_at ?? "now"}${
                state.exportResult.component_count !== undefined
                  ? ` · Components: ${state.exportResult.component_count}`
                  : ""
              }${
                state.exportResult.event_count !== undefined
                  ? ` · Truth Events: ${state.exportResult.event_count}`
                  : ""
              }`,
            }),
            h("text", {
              key: "export:json-preview",
              text: clampText(state.exportResult.rawJson, 3200),
            }),
          ),
        ]
      : []),
  );
}

function buildDashboardTree(state: DashboardState): UiNode {
  let body: UiNode;
  switch (state.tab) {
    case "components":
      body = buildComponentsTab(state);
      break;
    case "grants":
      body = buildGrantsTab(state);
      break;
    case "lineage":
      body = buildLineageTab(state);
      break;
    case "builds":
      body = buildBuildsTab(state);
      break;
    case "export":
      body = buildExportTab(state);
      break;
  }

  return h(
    "column",
    { key: "app:root" },
    buildHeader(state),
    buildTabBar(state.tab),
    h("column", { key: "app:main" }, body),
  );
}

// ---------------------------------------------------------------------------
// Host & Surface Bootstrap
// ---------------------------------------------------------------------------

async function main() {
  const rootEl = document.getElementById("loop-cloud-root");
  if (!rootEl) throw new Error("Missing #loop-cloud-root mount element");

  const host = createHost();
  host.provide(LoopCloudClientCapability, {
    create(ctx) {
      return createHttpCloudClient(ctx.signal);
    },
  });

  const appScope = host.scope({ name: "loop-cloud-dashboard" });
  const surface = createDomSurface({
    root: rootEl,
    signal: appScope.signal,
  });
  const clientLease = await appScope.acquire(LoopCloudClientCapability);
  const client = clientLease.value;

  const saved = loadSavedConfig();
  const state: DashboardState = {
    tab: "components",
    token: saved.token,
    org: saved.org || "local",
    project: saved.project || "default",
    knownOrgs: ["local"],
    busy: false,
    notice: null,
    error: null,
    health: null,
    healthError: null,
    components: [],
    selectedDigest: null,
    selectedDetail: null,
    previewResult: null,
    builds: [],
    selectedBuildId: null,
    exportResult: null,
  };

  const currentConfig = (): LoopCloudClientConfig => ({
    baseUrl: "",
    token: state.token,
    org: state.org,
    project: state.project,
  });

  let revision = 0;
  let renderRequested = false;
  let rendering = false;

  async function renderNow() {
    if (rendering) {
      renderRequested = true;
      return;
    }
    rendering = true;
    try {
      do {
        renderRequested = false;
        const frame: UiFrame = {
          revision,
          root: buildDashboardTree(state),
        };
        await surface.render(frame);
        revision++;
      } while (renderRequested && !appScope.signal.aborted);
    } finally {
      rendering = false;
    }
  }

  function scheduleRender() {
    if (renderRequested) return;
    renderRequested = true;
    queueMicrotask(() => {
      void renderNow();
    });
  }

  async function refreshHealth() {
    try {
      state.health = await client.getHealth();
      state.healthError = null;
    } catch (err) {
      state.healthError = err instanceof Error ? err.message : String(err);
    }
  }

  async function refreshAll() {
    state.busy = true;
    state.error = null;
    scheduleRender();
    try {
      await refreshHealth();
      const cfg = currentConfig();
      const [compsResult, buildsResult] = await Promise.allSettled([
        client.listComponents(cfg),
        client.listBuilds(cfg),
      ]);

      if (compsResult.status === "fulfilled") {
        state.components = compsResult.value;
        if (
          state.components.length &&
          !state.components.some((c) => c.digest === state.selectedDigest)
        ) {
          state.selectedDigest = state.components[0]!.digest;
        }
      } else if (state.token.trim()) {
        state.error =
          compsResult.reason instanceof Error
            ? compsResult.reason.message
            : String(compsResult.reason);
      }

      if (buildsResult.status === "fulfilled") {
        state.builds = buildsResult.value;
        if (
          state.builds.length &&
          !state.builds.some((b) => b.id === state.selectedBuildId)
        ) {
          state.selectedBuildId = state.builds[0]!.id;
        }
      }
    } finally {
      state.busy = false;
      scheduleRender();
    }
  }

  async function inspectComponentDetail(digest: string) {
    state.selectedDigest = digest;
    state.busy = true;
    state.error = null;
    scheduleRender();
    try {
      state.selectedDetail = await client.getComponent(currentConfig(), digest);
    } catch (err) {
      state.error = err instanceof Error ? err.message : String(err);
    } finally {
      state.busy = false;
      scheduleRender();
    }
  }

  async function handleEvent(key: string, type: string, value: unknown) {
    if (key === "input:token" && type === "change") {
      state.token = String(value ?? "");
      saveConfig(state.token, state.org, state.project);
      scheduleRender();
      return;
    }
    if (key === "input:org-select" && type === "change") {
      state.org = String(value ?? "local");
      saveConfig(state.token, state.org, state.project);
      await refreshAll();
      return;
    }
    if (key === "input:project" && type === "change") {
      state.project = String(value ?? "default");
      saveConfig(state.token, state.org, state.project);
      scheduleRender();
      return;
    }

    if (key.startsWith("tabs:btn:")) {
      const tab = key.split(":")[2] as TabId;
      state.tab = tab;
      state.error = null;
      state.notice = null;
      scheduleRender();
      if (tab === "lineage" && state.selectedDigest && !state.selectedDetail) {
        await inspectComponentDetail(state.selectedDigest);
      }
      return;
    }

    if (key === "btn:connect" || key === "btn:refresh-components" || key === "btn:refresh-builds") {
      state.notice = null;
      await refreshAll();
      return;
    }

    if (key === "btn:bootstrap-org") {
      state.busy = true;
      state.error = null;
      state.notice = null;
      scheduleRender();
      try {
        const res = await client.bootstrapLocalOrg(
          currentConfig(),
          state.org || "local",
          state.project || "default",
        );
        const newToken = res.token ?? res.api_token ?? res.bearer_token;
        if (newToken) state.token = newToken;
        const orgSlug = res.org?.slug ?? res.org?.name;
        if (orgSlug) {
          state.org = orgSlug;
          if (!state.knownOrgs.includes(orgSlug)) state.knownOrgs.push(orgSlug);
        }
        saveConfig(state.token, state.org, state.project);
        state.notice = `Bootstrapped org "${state.org}"${newToken ? " and captured Bearer token." : "."}`;
      } catch (err) {
        state.error = err instanceof Error ? err.message : String(err);
      } finally {
        state.busy = false;
      }
      await refreshAll();
      return;
    }

    if (key === "list:components" && type === "select" && typeof value === "string") {
      const idxStr = value.split(":")[2];
      const idx = Number(idxStr);
      const comp = Number.isInteger(idx) ? state.components[idx] : undefined;
      if (comp) {
        state.selectedDigest = comp.digest;
        state.selectedDetail = null;
        state.previewResult = null;
        scheduleRender();
      }
      return;
    }

    if (key === "btn:preview-component") {
      const digest = state.selectedDigest ?? state.components[0]?.digest;
      if (!digest) return;
      state.busy = true;
      state.error = null;
      scheduleRender();
      try {
        state.previewResult = await client.previewComponent(currentConfig(), digest);
      } catch (err) {
        state.error = err instanceof Error ? err.message : String(err);
      } finally {
        state.busy = false;
        scheduleRender();
      }
      return;
    }

    if (key === "btn:inspect-lineage" || key === "btn:fetch-lineage") {
      const digest = state.selectedDigest ?? state.components[0]?.digest;
      if (!digest) return;
      state.tab = "lineage";
      await inspectComponentDetail(digest);
      return;
    }

    if (key === "btn:jump-parent") {
      const parent =
        state.selectedDetail?.parent_digest ?? state.selectedDetail?.forked_from;
      if (parent) await inspectComponentDetail(parent);
      return;
    }

    if (key === "list:builds" && type === "select" && typeof value === "string") {
      const idxStr = value.split(":")[2];
      const idx = Number(idxStr);
      const job = Number.isInteger(idx) ? state.builds[idx] : undefined;
      if (job) {
        state.selectedBuildId = job.id;
        scheduleRender();
      }
      return;
    }

    if (key.startsWith("btn:cancel-build:")) {
      const idPart = key.slice("btn:cancel-build:".length);
      const job = state.builds.find((b) => safeKeyPart(b.id, 40) === idPart);
      if (!job) return;
      state.busy = true;
      state.error = null;
      scheduleRender();
      try {
        await client.cancelBuild(currentConfig(), job.id);
        state.notice = `Cancellation requested for build ${job.id}.`;
      } catch (err) {
        state.error = err instanceof Error ? err.message : String(err);
      } finally {
        state.busy = false;
      }
      await refreshAll();
      return;
    }

    if (key === "btn:export-bundle") {
      state.busy = true;
      state.error = null;
      state.notice = null;
      scheduleRender();
      try {
        const exported = await client.exportOrgBundle(currentConfig());
        state.exportResult = exported;
        client.triggerDownload(
          `loop-cloud-${state.org || "org"}-bundle.json`,
          exported.rawJson,
        );
        state.notice = `Exported bundle (${exported.checksum}).`;
      } catch (err) {
        state.error = err instanceof Error ? err.message : String(err);
      } finally {
        state.busy = false;
        scheduleRender();
      }
      return;
    }

    if (key === "btn:download-bundle" && state.exportResult) {
      client.triggerDownload(
        `loop-cloud-${state.org || "org"}-bundle.json`,
        state.exportResult.rawJson,
      );
    }
  }

  window.addEventListener(
    "pagehide",
    () => {
      void host.dispose("pagehide");
    },
    { once: true },
  );

  await renderNow();
  void refreshAll();

  while (!appScope.signal.aborted) {
    const event = await surface.nextEvent();
    if (!event) break;
    await handleEvent(event.key, event.type, event.value);
  }
}

void main().catch((err) => {
  const root = document.getElementById("loop-cloud-root");
  if (root) {
    root.textContent = `Loop Cloud Dashboard failed to initialize: ${
      err instanceof Error ? err.message : String(err)
    }`;
  }
  console.error(err);
});
