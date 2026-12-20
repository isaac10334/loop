import { defineCapability } from "@loop-kit/capabilities";
import { createHost } from "@loop-kit/host";
import { createDomSurface } from "@loop-kit/host-browser";
import { h, type UiFrame, type UiNode } from "@loop-kit/ui";

// Share the pure v1 response validators, not the workbench UI, transport or demo catalog.
import { catalog, disposition, type Release } from "../../../site/workbench/registry.js";

export interface HealthStatus {
  readonly status: string;
  readonly compiler?: boolean;
  readonly storage?: { db: string; blobs: string };
}

export interface OrgSummary {
  readonly id?: string;
  readonly slug?: string;
  readonly name?: string;
  readonly project?: string;
  readonly project_slug?: string;
}

type PreviewResult = ReturnType<typeof disposition>;
interface LineageNode {
  release_id: string;
  digest: string;
  name: string;
  version: string;
  org_slug: string;
  project_slug: string;
  forked_from_digest: string | null;
}

function reviewable(row: Release): boolean {
  // Never truncate an approval list to fit the UI frame budget.
  return !row.reviewBlocked && row.capabilities.length <= 16 &&
    row.capabilities.every(cap => cap.length <= 128 && !/\s/u.test(cap));
}

function sameRelease(a: Release, b: Release): boolean {
  return a.id === b.id && a.sha256 === b.sha256 && a.org === b.org && a.project === b.project &&
    a.name === b.name && a.version === b.version && a.witWorld === b.witWorld && a.summary === b.summary &&
    a.parent === b.parent && a.reviewBlocked === b.reviewBlocked &&
    JSON.stringify(a.capabilities) === JSON.stringify(b.capabilities);
}

function lineage(reply: { component: unknown; lineage: LineageNode[] }, selected: Release): LineageNode[] {
  const [head] = catalog({ components: [reply.component] });
  // The server may resolve legacy ancestry by digest alone. Only the detail
  // record pins its immediate parent. Verify one hop per explicit inspection.
  const chain = reply.lineage.slice(0, selected.parent ? 2 : 1);
  if (!head || !sameRelease(head, selected) || !Array.isArray(chain) || !chain.length || chain.length > 32 ||
      chain[0]?.release_id !== selected.id || chain[0]?.digest !== selected.sha256 ||
      chain[0]?.org_slug !== selected.org || chain[0]?.project_slug !== selected.project ||
      chain[0]?.name !== selected.name || chain[0]?.version !== selected.version ||
      chain[0]?.forked_from_digest !== (reply.component as LineageNode).forked_from_digest ||
      (chain.length > 1 && chain[1]?.release_id !== selected.parent) ||
      new Set(chain.map(edge => edge.release_id)).size !== chain.length ||
      !chain.every((edge, i) => typeof edge.release_id === "string" && /^[0-9a-f]{32}$/i.test(edge.release_id) &&
        typeof edge.digest === "string" && /^[0-9a-f]{64}$/.test(edge.digest) &&
        (!i || chain[i - 1]!.forked_from_digest === edge.digest) &&
        [edge.name, edge.version, edge.org_slug, edge.project_slug].every(str => typeof str === "string"))) {
    throw new Error("Lineage does not match the selected release. Refresh the registry.");
  }
  return chain;
}

export interface BuildJobRecord {
  readonly id: string;
  readonly status: string;
  readonly compiler?: boolean;
  readonly org_id: string;
  readonly project_id: string;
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
  readonly checksum: string;
  readonly exported_at: number;
  readonly org: string;
  readonly component_count: number;
  readonly event_count: number;
  /** Original response body. Only this, never the display preview, is restorable. */
  readonly snapshot: Blob;
  readonly preview: string;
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
// Loop Kit Capability: loop:cloud/client@0.2.0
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
  ): Promise<BootstrapOrgResult>;
  listComponents(config: LoopCloudClientConfig): Promise<Release[]>;
  getComponent(config: LoopCloudClientConfig, selected: Release): Promise<LineageNode[]>;
  previewComponent(config: LoopCloudClientConfig, selected: Release, grants: string[]): Promise<PreviewResult>;
  listBuilds(config: LoopCloudClientConfig): Promise<BuildJobRecord[]>;
  listCompilations(config: LoopCloudClientConfig): Promise<BuildJobRecord[]>;
  readCompilation(config: LoopCloudClientConfig, id: string): Promise<BuildJobRecord>;
  cancelCompilation(config: LoopCloudClientConfig, id: string): Promise<BuildJobRecord>;
  cancelBuild(
    config: LoopCloudClientConfig,
    buildId: string,
  ): Promise<BuildJobRecord | { ok: boolean }>;
  exportOrgBundle(config: LoopCloudClientConfig): Promise<ExportBundleResult>;
}

export const LoopCloudClientCapability = defineCapability<LoopCloudClient>({
  id: "loop:cloud/client",
  version: "0.2.0",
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
      output: { type: "array", items: { type: "object" } },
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
      effects: [
        { operation: "net.fetch", resource: "/api/v1/orgs" },
        { operation: "net.fetch", resource: "/api/v1/builds" },
      ],
    },
    {
      name: "listCompilations", input: { type: "object" }, output: { type: "array" },
      effects: [{ operation: "net.fetch", resource: "/api/v1/orgs" },
        { operation: "net.fetch", resource: "/api/v1/compilations" }],
    },
    {
      name: "readCompilation", input: { type: "object" }, output: { type: "object" },
      effects: [{ operation: "net.fetch", resource: "/api/v1/orgs" },
        { operation: "net.fetch", resource: "/api/v1/compilations/:id" }],
    },
    {
      name: "cancelCompilation", input: { type: "object" }, output: { type: "object" },
      effects: [{ operation: "net.fetch", resource: "/api/v1/orgs" },
        { operation: "net.fetch", resource: "/api/v1/compilations/:id/cancel" }],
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

function cancelBuildKey(job: BuildJobRecord, index: number): string {
  return `btn:cancel-build:${index}:${job.compiler ? "compiler" : "legacy"}:${safeKeyPart(job.id, 40)}`;
}

function shortDigest(digest: string): string {
  if (!digest) return "unknown";
  const clean = digest.startsWith("sha256:") ? digest.slice(7) : digest;
  return `sha256:${clean.slice(0, 12)}…`;
}

export function createHttpCloudClient(signal: AbortSignal): LoopCloudClient {
  async function request(
    config: LoopCloudClientConfig,
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (!headers.has("Accept")) headers.set("Accept", "application/json");
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    if (config.token.trim()) {
      headers.set("Authorization", `Bearer ${config.token.trim()}`);
    }
    const url = `${config.baseUrl.replace(/\/$/, "")}${path}`;
    const res = await fetch(url, {
      ...init,
      headers, credentials: "omit", redirect: "error", mode: "same-origin", cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });

    if (!res.ok) {
      const message = [401, 403].includes(res.status) ? "Access denied" : "Registry request failed";
      throw new Error(`${message} (HTTP ${res.status}).`);
    }
    return res;
  }

  async function requestJson<T>(config: LoopCloudClientConfig, path: string, init?: RequestInit): Promise<T> {
    const response = await request(config, path, init);
    return await response.json() as T;
  }

  async function compilerScope(config: LoopCloudClientConfig) {
    if (!config.token || !config.org || !config.project) throw new Error("Select an organization and project for compiler jobs.");
    const { org, projects } = await requestJson<{
      org: { id: string; slug: string }; projects: { id: string; org_id: string; slug: string }[];
    }>(config, "/api/v1/orgs");
    if (!org?.id || org.slug !== config.org || !Array.isArray(projects)) throw new Error("Token belongs to a different organization.");
    const project = projects.find(p => p.org_id === org.id && p.slug === config.project);
    if (!project?.id) throw new Error("Selected project is unavailable.");
    return { org: org.id, project: project.id };
  }

  function compilation(value: unknown, config: LoopCloudClientConfig, scope: { org: string; project: string }): BuildJobRecord {
    const row = value as Record<string, unknown>;
    if (!row || typeof row !== "object" || typeof row.id !== "string" || !/^[0-9a-f]{32}$/.test(row.id) ||
        row.project !== config.project || typeof row.status !== "string" || !Array.isArray(row.events)) {
      throw new Error("Invalid compiler job response.");
    }
    const events = row.events.map(value => {
      const event = value as Record<string, unknown>;
      if (!event || !Number.isSafeInteger(event.seq) || !Number.isSafeInteger(event.generation) ||
          typeof event.kind !== "string" || !/^[a-z-]{1,40}$/.test(event.kind) || !Number.isSafeInteger(event.at_ms) ||
          (event.worker !== undefined && (typeof event.worker !== "string" || !/^[a-z0-9-]{1,32}$/.test(event.worker)))) {
        throw new Error("Invalid compiler event response.");
      }
      return `#${event.seq} · ${event.kind} · generation ${event.generation} · ${event.at_ms}${event.worker ? ` · ${event.worker}` : ""}`;
    });
    const facts: string[] = [];
    for (const [field, label] of [['source_sha256', 'Source'], ['digest', 'Artifact']] as const) {
      const value = row[field];
      if (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) facts.push(`${label} SHA-256: ${value}`);
    }
    if (row.units === 0 || row.units === 1) facts.push(`Settled output units: ${row.units}`);
    const diagnostic = row.error as Record<string, unknown> | undefined;
    const error = diagnostic && typeof diagnostic.code === "string" && /^[a-z-]{1,40}$/.test(diagnostic.code)
      ? `Diagnostic: ${diagnostic.code}${Number.isSafeInteger(diagnostic.line) && Number.isSafeInteger(diagnostic.column) ? ` (${diagnostic.line}:${diagnostic.column})` : ""}` : undefined;
    return { id: row.id, status: /^[a-z-]{1,40}$/.test(row.status) ? row.status : "unknown", compiler: true, org_id: scope.org, project_id: scope.project,
      lease_generation: typeof row.generation === "number" ? row.generation : undefined,
      logs: [...events, ...(error ? [error] : []), ...facts] };
  }

  return {
    async getHealth(): Promise<HealthStatus> {
      const res = await fetch("/healthz", {
        headers: { Accept: "application/json" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), redirect: "error",
      });
      if (!res.ok) throw new Error(`Health check failed: HTTP ${res.status}`);
      return (await res.json()) as HealthStatus;
    },

    async bootstrapLocalOrg(config, orgName) {
      return requestJson<BootstrapOrgResult>({ ...config, token: "" }, "/api/v1/orgs", {
        method: "POST", body: JSON.stringify({ slug: orgName, display_name: orgName }),
      });
    },

    async listComponents(config) {
      const query = new URLSearchParams({ org: config.org });
      if (config.project) query.set("project", config.project);
      const rows = catalog(await requestJson(config, `/api/v1/components?${query}`));
      if (rows.some(row => row.org !== config.org || (config.project && row.project !== config.project))) {
        throw new Error("Registry returned an unexpected organization or project.");
      }
      return rows;
    },

    async getComponent(config, selected) {
      const path = `/api/v1/components/${selected.sha256}?release_id=${selected.id}`;
      return lineage(await requestJson(config, path), selected);
    },

    async previewComponent(config, selected, grants) {
      if (!reviewable(selected) || grants.some(cap => !selected.capabilities.includes(cap))) {
        throw new Error("Review the complete request before preview.");
      }
      const reply = await requestJson(config, `/api/v1/preview?release_id=${selected.id}`, {
        method: "POST",
        body: JSON.stringify({ digest: selected.sha256, granted_capabilities: grants, input_json: {} }),
      });
      return disposition(reply, selected, grants);
    },

    async listBuilds(config) {
      // This endpoint is bearer-scoped and ignores catalog query parameters.
      const { org, projects } = await requestJson<{
        org: { id: string; slug: string }; projects: { id: string; org_id: string; slug: string }[];
      }>(config, "/api/v1/orgs");
      if (!org.id || org.slug !== config.org) throw new Error("Token belongs to a different organization.");
      const visible = new Set(projects.filter(p => p.org_id === org.id && (!config.project || p.slug === config.project)).map(p => p.id));
      const { jobs } = await requestJson<{ jobs: BuildJobRecord[] }>(config, "/api/v1/builds");
      return jobs.filter(job => job.org_id === org.id && visible.has(job.project_id));
    },

    async listCompilations(config) {
      const scope = await compilerScope(config);
      const rows = await requestJson<unknown>(config, `/api/v1/compilations?${new URLSearchParams({ project: config.project })}`);
      if (!Array.isArray(rows)) throw new Error("Invalid compiler job list.");
      return rows.map(row => compilation(row, config, scope));
    },

    async readCompilation(config, id) {
      const scope = await compilerScope(config);
      const row = compilation(await requestJson(config, `/api/v1/compilations/${encodeURIComponent(id)}?after=0`), config, scope);
      if (row.id !== id) throw new Error("Compiler job selection changed.");
      return row;
    },

    async cancelCompilation(config, id) {
      const scope = await compilerScope(config);
      const row = compilation(await requestJson(config, `/api/v1/compilations/${encodeURIComponent(id)}/cancel`, { method: "POST" }), config, scope);
      if (row.id !== id) throw new Error("Compiler job selection changed.");
      return row;
    },

    async cancelBuild(config, buildId) {
      return requestJson<BuildJobRecord | { ok: boolean }>(
        config,
        `/api/v1/builds/${encodeURIComponent(buildId)}/cancel`,
        { method: "POST", body: JSON.stringify({}) },
      );
    },

    async exportOrgBundle(config) {
      const response = await request(config, "/api/v1/export", {
        method: "POST", body: JSON.stringify({ org_slug: config.org }),
      });
      // Parsing is for display only. Re-encoding can round provenance integers
      // above Number.MAX_SAFE_INTEGER and invalidate the server's checksum.
      const snapshot = await response.blob();
      const text = await snapshot.text();
      const bundle = JSON.parse(text);
      if (bundle?.org?.slug !== config.org || typeof bundle.bundle_sha256 !== "string" ||
          !/^[a-f0-9]{64}$/.test(bundle.bundle_sha256) || !Number.isSafeInteger(bundle.exported_at) ||
          !Array.isArray(bundle.components) || !Array.isArray(bundle.truth_events)) {
        throw new Error("Invalid export.");
      }
      return {
        checksum: bundle.bundle_sha256, org: bundle.org.slug, exported_at: bundle.exported_at,
        component_count: bundle.components.length, event_count: bundle.truth_events.length,
        snapshot, preview: clampText(text, 3200),
      };
    },
  };
}

function downloadBundle({ org, snapshot }: ExportBundleResult) {
  const url = URL.createObjectURL(snapshot);
  const anchor = document.createElement("a");
  try {
    anchor.href = url;
    anchor.download = `loop-cloud-${org}-bundle.json`;
    anchor.hidden = true;
    document.body.append(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

// ---------------------------------------------------------------------------
// Dashboard State & Actions
// ---------------------------------------------------------------------------

type TabId = "components" | "grants" | "lineage" | "builds" | "export";

interface DashboardState {
  tab: TabId;
  org: string;
  project: string;
  busy: boolean;
  notice: string | null;
  error: string | null;

  health: HealthStatus | null;
  healthError: string | null;

  components: Release[];
  page: number;
  selected: Release | null;
  lineage: LineageNode[];
  grants: Set<string>;
  previewResult: PreviewResult | null;

  builds: BuildJobRecord[];
  buildsError: string | null;
  bootstrapToken: "masked" | "shown" | null;
  selectedBuildId: string | null;
  selectedBuildCompiler: boolean;
  compilerDetail: BuildJobRecord | null;
  compilerError: string | null;

  exportResult: ExportBundleResult | null;
}

function buildHeader(state: DashboardState): UiNode {
  const dbBackend = state.health?.storage?.db ?? "unknown";
  const blobBackend = state.health?.storage?.blobs ?? "unknown";
  const healthOk = state.health && !state.healthError;
  const statusText = state.healthError
    ? `OFFLINE (${clampText(state.healthError, 60)})`
    : state.health
      ? `${String(state.health.status ?? "OK").toUpperCase()} · DB:${dbBackend} · BLOB:${blobBackend}`
      : "CHECKING /healthz…";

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
          text: "Private registry · Choose a release to review its requests and lineage",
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
        h("input", {
          key: "input:org",
          label: "Organization",
          value: state.org,
          disabled: state.busy,
        }),
        h("text", { key: "lbl:project", text: "PROJECT (blank for all)", tone: "muted" }),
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
    state.bootstrapToken && h("row", { key: "panel:bootstrap" },
      h("text", { key: "bootstrap:warning", text: "Save the new admin token in a password manager before leaving. It cannot be recovered." }),
      action("btn:reveal", state.bootstrapToken === "shown" ? "Hide admin token" : "Reveal admin token", state.busy),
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

const pageSize = 8;
function action(key: string, label: string, disabled = false) {
  return h("button", { key, label, text: label, disabled });
}
function releaseName(row: Release) {
  return `${clampText(row.name, 90)}@${clampText(row.version, 48)}`;
}
function pickRelease() {
  return h("text", { key: "comp:pick", text: "Select a release under Components & WIT." });
}
function buildComponentsTab(state: DashboardState): UiNode {
  const { selected, busy, components, previewResult: result } = state;
  const start = state.page * pageSize;
  const rows = components.slice(start, start + pageSize).map(row => {
    const key = `comp:row:${row.id}`;
    const active = row.id === selected?.id;
    const title = `${clampText(row.project, 64)} / ${releaseName(row)}`;
    return h("row", { key, label: `${title} · release ${row.id}`, disabled: busy },
      h("text", { key: `${key}:name`, text: `${active ? "▶ " : ""}${title}` }),
      h("text", { key: `${key}:id`, text: row.id }),
      h("text", { key: `${key}:digest`, text: shortDigest(row.sha256) }),
      h("text", { key: `${key}:caps`, text: reviewable(row) ? `${row.capabilities.length} requested` : "Review blocked" }),
    );
  });
  return h("column", { key: "tab:components" },
    h("row", { key: "comp:toolbar" },
      h("text", { key: "comp:count", text: `${components.length} releases` }),
      components.length > pageSize && action("btn:previous", "Previous", !start || busy),
      components.length > pageSize && action("btn:next", "Next", start + pageSize >= components.length || busy),
      action("btn:refresh-components", "Refresh Components", busy),
    ),
    rows.length ? h("table", { key: "list:components", label: "Releases" }, ...rows) :
      h("text", { key: "comp:none", text: "No releases loaded. Check the organization, project and read access." }),
    selected ? h("column", { key: "panel:comp-detail" },
      h("row", { key: "comp-detail:header" },
        h("text", { key: "comp-detail:title", text: releaseName(selected) }),
        action("btn:inspect-lineage", "Inspect Lineage", busy),
        action("btn:review", "Review requests", busy),
        action("btn:preview-component", "Sandbox Preview", busy || !reviewable(selected)),
      ),
      h("text", { key: "comp-detail:id", text: clampText(selected.summary, 900) }),
      h("text", { key: "comp-detail:digest", text: `SHA-256: ${selected.sha256}` }),
      h("text", { key: "comp-detail:world", text: `WIT: ${clampText(selected.witWorld, 256)}` }),
      h("text", { key: "comp-detail:caps", text: reviewable(selected)
        ? `Next preview: ${state.grants.size} of ${selected.capabilities.length} requests approved. Approvals clear after use or refresh.`
        : "Preview unavailable: the complete request cannot be reviewed safely here." }),
      result && h("column", { key: "panel:preview-result" },
        h("text", { key: "preview:title", text: `${result.code} · ${result.summary}`, tone: result.ok ? "accent" : "danger" }),
        h("text", { key: "preview:output", text: clampText(result.details, 3200) }),
      ),
    ) : pickRelease(),
  );
}

function buildGrantsTab(state: DashboardState): UiNode {
  const row = state.selected;
  if (!row) return pickRelease();
  return h("column", { key: "tab:grants" },
    h("text", { key: "grants:header", text: `${releaseName(row)} · ${row.id}` }),
    h("text", { key: "grants:policy-note", text: "Approve requests for one sandbox preview only. No credentials or host services are attached." }),
    !reviewable(row) ? h("text", { key: "grants:blocked", text: "Cannot show the complete request safely. Preview disabled." }) :
      row.capabilities.length ? row.capabilities.map((cap, i) =>
        h("row", { key: `grant:row:${i}` },
          h("text", { key: `grant:name:${i}`, text: cap }),
          h("toggle", { key: `approve:${row.id}:${i}`, label: `Approve ${cap}`, value: state.grants.has(cap), disabled: state.busy }),
        )) : h("text", { key: "grants:none", text: "No capabilities requested." }),
    action("btn:back", "Back to release", state.busy),
  );
}

function buildLineageTab(state: DashboardState): UiNode {
  if (!state.selected) return pickRelease();
  const chain = state.lineage;
  return h("column", { key: "tab:lineage" },
    h("row", { key: "lineage:header" },
      h("text", { key: "lineage:title", text: `Visible ancestry · ${state.selected.id}` }),
      action("btn:fetch-lineage", "Fetch Component Lineage", state.busy),
    ),
    ...chain.map((edge, i) => h("column", { key: `panel:lineage:${i}` },
      h("text", { key: `lineage:node:name:${i}`, text: `${i === 0 ? "Selected" : `Ancestor ${i}`} · ${clampText(`${edge.org_slug}/${edge.project_slug}/${edge.name}@${edge.version}`, 180)}` }),
      h("text", { key: `lineage:node:id:${i}`, text: edge.release_id }),
      h("text", { key: `lineage:node:digest:${i}`, text: `SHA-256: ${edge.digest}` }),
    )),
    !!chain[0]?.forked_from_digest && !chain[1] && h("text", {
      key: "lineage:limit", text: "Parent identity unavailable. A digest alone cannot prove the parent release.",
    }),
    !!chain[1]?.forked_from_digest && h("text", {
      key: "lineage:next", text: "Inspect the parent to verify the next hop.",
    }),
    !!chain[1] && action("btn:jump-parent", "Inspect parent release", state.busy),
    action("btn:back", "Back to release", state.busy),
  );
}

function buildBuildsTab(state: DashboardState): UiNode {
  const terminalStatuses = new Set(["succeeded", "failed", "cancelled", "canceled"]);
  const selectedBuild =
    state.builds.find((b) => b.id === state.selectedBuildId && !!b.compiler === state.selectedBuildCompiler) ??
    state.builds.find(b => !b.compiler) ??
    null;

  // Reserve room for both providers when the legacy list fills the frame.
  const indexed = state.builds.map((job, idx) => ({ job, idx }));
  const legacy = indexed.filter(item => !item.job.compiler);
  const compiler = indexed.filter(item => item.job.compiler);
  const legacyLimit = Math.min(legacy.length, Math.max(16, 32 - compiler.length));
  const visible = legacy.length && compiler.length
    ? [...legacy.slice(0, legacyLimit), ...compiler.slice(0, 32 - legacyLimit)] : indexed.slice(0, 32);
  const jobRows = visible.map(({ job, idx }) => {
    const key = `build:row:${idx}:${safeKeyPart(job.id, 24)}`;
    const lease = job.lease_generation ?? job.leaseGeneration ?? 0;
    const idem = job.idempotency_key ?? job.idempotencyKey ?? "-";
    const isSel = selectedBuild?.id === job.id && !!selectedBuild.compiler === !!job.compiler;
    const isTerminal = terminalStatuses.has(job.status.toLowerCase()) || (job.compiler && !["queued", "running", "uploaded"].includes(job.status));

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
        text: `${isSel ? "▶ " : ""}${job.compiler ? "Compiler · " : ""}${job.id}`,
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
                key: cancelBuildKey(job, idx),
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

  const detail = selectedBuild?.compiler ? state.compilerDetail : selectedBuild;
  const logText = selectedBuild?.compiler && !detail ? state.compilerError ?? "Select a compiler job to load events." : detail
    ? Array.isArray(detail.logs)
      ? detail.logs.join("\n") || "(no events recorded)"
      : detail.logs ?? detail.error ?? "(no build logs recorded)"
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
    ...(state.buildsError ? [h("text", { key: "builds:error", text: state.buildsError, tone: "danger" })] : []),
    ...(state.compilerError && !selectedBuild?.compiler ? [h("text", { key: "compiler:error", text: state.compilerError, tone: "danger" })] : []),
    ...(jobRows.length
      ? [h("table", { key: "list:builds", label: "Build Jobs" }, ...jobRows)]
      : [
          h("text", {
            key: "builds:none",
            text: state.buildsError ?? "No build jobs found.",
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
              text: `${selectedBuild.compiler ? "EVENTS" : "LOGS"} · ${selectedBuild.id} (${selectedBuild.status.toUpperCase()})`,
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
              text: `Checksum: ${state.exportResult.checksum}`,
              tone: "accent",
            }),
            h("text", {
              key: "export:meta",
              text: `Org: ${state.exportResult.org} · Exported: ${state.exportResult.exported_at}` +
                ` · Components: ${state.exportResult.component_count} · Truth Events: ${state.exportResult.event_count}`,
            }),
            h("text", {
              key: "export:json-preview",
              text: state.exportResult.preview,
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

  // Earlier versions persisted a bearer token. Never reconnect with saved credentials.
  try { localStorage.removeItem("loop.cloud.dashboard.v1"); } catch { /* unavailable */ }
  // The DOM adapter records both UiFrame values and UiEvent payloads. Keep
  // credentials in this browser-owned field and a private committed connection.
  const tokenField = document.createElement("input");
  tokenField.type = "password";
  tokenField.id = "dashboard-token";
  tokenField.setAttribute("aria-label", "Bearer Token");
  tokenField.autocomplete = "off";
  tokenField.spellcheck = false;
  tokenField.maxLength = 4096;
  let bearer = "";
  let connectionEpoch = 0;
  const state: DashboardState = {
    tab: "components",
    org: "local",
    project: "default",
    busy: false,
    notice: null,
    error: null,
    health: null,
    healthError: null,
    components: [],
    page: 0, selected: null, lineage: [], grants: new Set(),
    previewResult: null,
    builds: [], buildsError: null, bootstrapToken: null,
    selectedBuildId: null, selectedBuildCompiler: false, compilerDetail: null, compilerError: null,
    exportResult: null,
  };

  const currentConfig = (): LoopCloudClientConfig => ({
    baseUrl: "",
    token: bearer,
    org: state.org,
    project: state.project,
  });

  let revision = 0;
  async function renderNow() {
    const frame: UiFrame = { revision: revision++, root: buildDashboardTree(state) };
    const painted = surface.render(frame);
    // The surface replaces its tree synchronously before the next paint.
    tokenField.type = state.bootstrapToken === "shown" ? "text" : "password";
    tokenField.disabled = state.busy;
    rootEl!.querySelector('[data-loop-key="lbl:token"]')!.after(tokenField);
    await painted;
  }

  function select(row: Release | null) {
    state.selected = row;
    state.lineage = [];
    state.grants.clear();
    state.previewResult = null;
  }

  function reset() {
    select(null);
    state.page = 0;
    state.components = [];
    state.selectedBuildId = null;
    state.selectedBuildCompiler = false;
    state.compilerDetail = null;
    state.compilerError = null;
    state.builds = [];
    state.buildsError = null;
    state.exportResult = null;
  }

  async function refreshAll() {
    const previous = state.selected;
    reset();
    if (!state.org) throw new Error("Enter an organization.");
    const cfg = currentConfig();
    const epoch = connectionEpoch;
    const valid = () => connectionEpoch === epoch && !appScope.signal.aborted && bearer === cfg.token && tokenField.value.trim() === cfg.token && state.org === cfg.org && state.project === cfg.project;
    const [health, releases, builds] = await Promise.allSettled([
      client.getHealth(), client.listComponents(cfg), cfg.token ? client.listBuilds(cfg) : Promise.resolve([]),
    ]);
    if (!valid()) throw new Error("Connection changed.");
    state.health = health.status === "fulfilled" ? health.value : null;
    state.healthError = state.health ? null : "Health check failed";
    if (releases.status === "rejected") throw releases.reason;
    state.components = releases.value;
    if (builds.status === "fulfilled") state.builds = builds.value;
    else state.buildsError = "Jobs unavailable. Confirm the bearer has read access in this organization.";
    if (state.health?.compiler === true && cfg.token) {
      if (!cfg.project) state.compilerError = "Select a project to view compiler jobs.";
      else {
        try { const jobs = await client.listCompilations(cfg); if (!valid()) throw new Error("Connection changed."); state.builds.push(...jobs); }
        catch { state.compilerError = "Compiler jobs unavailable. Confirm the bearer and project have read access."; }
      }
    }
    if (!valid()) throw new Error("Connection changed.");
    if (previous) {
      const index = state.components.findIndex(row => sameRelease(row, previous));
      if (index >= 0) {
        select(state.components[index]!);
        state.page = Math.floor(index / pageSize);
      } else state.notice = "Selection unavailable or changed. Review a release again.";
    }
  }

  async function inspect() {
    state.tab = "lineage";
    state.lineage = [];
    if (state.selected) state.lineage = await client.getComponent(currentConfig(), state.selected);
  }

  // A blur-triggered frame would replace the button between pointer down and
  // click. Keep focus until activation and read all connection fields together.
  // A cancelled press never performs a network operation.
  const connectionButtons = '[data-loop-key="btn:connect"], [data-loop-key="btn:bootstrap-org"]';
  rootEl.addEventListener("mousedown", event => {
    if (event.button === 0 && event.target instanceof Element && event.target.closest(connectionButtons) &&
        document.activeElement instanceof HTMLInputElement && rootEl.contains(document.activeElement)) {
      event.preventDefault();
    }
  }, { signal: appScope.signal });

  function commitConnection(source: "edit" | "activation") {
    const read = (field: string) => rootEl!.querySelector<HTMLInputElement>(`[data-loop-key="input:${field}"]`)!.value.trim();
    const token = tokenField.value.trim(), org = read("org"), project = read("project");
    if (source === "activation" && token === bearer && org === state.org && project === state.project) return;
    reset();
    state.tab = "components";
    if (token !== bearer) state.bootstrapToken = null;
    bearer = tokenField.value = token;
    Object.assign(state, { org, project });
  }

  async function connectionChanged() {
    commitConnection("edit");
    if (state.bootstrapToken) state.bootstrapToken = "masked";
    state.error = null;
    state.notice = "Connection changed. Connect to load releases.";
  }

  tokenField.addEventListener("input", () => {
    // Revoke visible private state immediately, even if an old request settles late.
    tokenField.type = "password";
    if (tokenField.value.trim() !== bearer) {
      connectionEpoch++;
      reset();
      state.bootstrapToken = null;
      state.error = null;
      state.notice = "Connection changed. Connect to load releases.";
      void renderNow();
    }
  }, { signal: appScope.signal });
  tokenField.addEventListener("change", () => {
    void dispatch(connectionChanged);
  }, { signal: appScope.signal });

  async function handleEvent(key: string, type: string, value: unknown) {
    state.error = state.notice = null;
    if (key === "btn:connect" || key === "btn:bootstrap-org") {
      commitConnection("activation");
    } else if ((key.startsWith("input:") && type === "change") || tokenField.value.trim() !== bearer) {
      return connectionChanged();
    }
    if (key === "btn:reveal" && state.bootstrapToken) {
      state.bootstrapToken = state.bootstrapToken === "shown" ? "masked" : "shown";
      return;
    }
    if (state.bootstrapToken) state.bootstrapToken = "masked";
    if (key.startsWith("tabs:btn:") || key === "btn:back" || key === "btn:review") {
      state.tab = key === "btn:back" ? "components" : key === "btn:review" ? "grants" : key.split(":")[2] as TabId;
      if (state.tab === "lineage") await inspect();
      return;
    }
    if (key === "btn:connect" || key === "btn:refresh-components" || key === "btn:refresh-builds") {
      const selectedId = key === "btn:refresh-builds" ? state.selectedBuildId : null;
      const selectedCompiler = state.selectedBuildCompiler;
      await refreshAll();
      const job = state.builds.find(b => b.id === selectedId && !!b.compiler === selectedCompiler);
      if (job) {
        state.selectedBuildId = job.id;
        state.selectedBuildCompiler = !!job.compiler;
        if (job.compiler) {
          const cfg = currentConfig(), epoch = connectionEpoch;
          try {
            const detail = await client.readCompilation(cfg, job.id);
            if (connectionEpoch === epoch && !appScope.signal.aborted && tokenField.value.trim() === cfg.token && bearer === cfg.token) {
              state.compilerDetail = detail;
              state.builds[state.builds.indexOf(job)] = detail;
            }
          } catch { state.compilerError = "Compiler events unavailable. Refresh or select the job again."; }
        }
      }
      if (state.tab === "lineage") await inspect();
      return;
    }
    if (key === "btn:bootstrap-org") {
      reset();
      const res = await client.bootstrapLocalOrg(currentConfig(), state.org);
      if (!res.token || res.org?.slug !== state.org) throw new Error("Unexpected bootstrap reply.");
      if (appScope.signal.aborted) return;
      bearer = tokenField.value = res.token;
      state.bootstrapToken = "masked";
      state.project = "default";
      state.notice = "Local organization created. This session holds its token until you leave.";
      await refreshAll();
      return;
    }
    if (key === "btn:previous" || key === "btn:next") {
      state.page += key === "btn:next" ? 1 : -1;
      select(null);
      return;
    }
    if (key === "list:components" && type === "select") {
      select(state.components.find(row => `comp:row:${row.id}` === value) ?? null);
      return;
    }
    const row = state.selected;
    if (row && type === "change" && key.startsWith(`approve:${row.id}:`) && reviewable(row)) {
      const cap = row.capabilities[Number(key.split(":")[2])];
      if (cap && value === true) state.grants.add(cap);
      else if (cap) state.grants.delete(cap);
      state.previewResult = null;
      return;
    }
    if (key === "btn:preview-component" && row) {
      const grants = [...state.grants];
      state.grants.clear();
      state.previewResult = null;
      state.previewResult = await client.previewComponent(currentConfig(), row, grants);
      return;
    }
    if (key === "btn:inspect-lineage" || key === "btn:fetch-lineage") {
      await inspect();
      return;
    }
    if (key === "btn:jump-parent" && row) {
      const parent = state.lineage[1];
      if (!parent || parent.release_id !== row.parent) return;
      const index = state.components.findIndex(item => item.id === parent.release_id && item.sha256 === parent.digest);
      if (index < 0) {
        state.notice = "Parent is outside this list. Change the project filter to inspect it.";
        return;
      }
      select(state.components[index]!);
      state.page = Math.floor(index / pageSize);
      await inspect();
      return;
    }

    if (key === "list:builds" && type === "select" && typeof value === "string") {
      const idxStr = value.split(":")[2];
      const idx = Number(idxStr);
      const job = Number.isInteger(idx) ? state.builds[idx] : undefined;
      if (job && value === `build:row:${idx}:${safeKeyPart(job.id, 24)}`) {
        state.selectedBuildId = job.id;
        state.selectedBuildCompiler = !!job.compiler;
        state.compilerDetail = null;
        state.compilerError = null;
        if (job.compiler) {
          const cfg = currentConfig(), epoch = connectionEpoch;
          try {
            const detail = await client.readCompilation(cfg, job.id);
            if (connectionEpoch === epoch && !appScope.signal.aborted && tokenField.value.trim() === cfg.token && bearer === cfg.token) {
              state.compilerDetail = detail;
              state.builds[state.builds.indexOf(job)] = detail;
            }
          }
          catch { state.compilerError = "Compiler events unavailable. Refresh or select the job again."; }
        }
      }
      return;
    }

    if (key.startsWith("btn:cancel-build:") && type === "activate") {
      const idx = Number(key.slice("btn:cancel-build:".length).split(":")[0]);
      const job = Number.isInteger(idx) && idx >= 0 ? state.builds[idx] : undefined;
      if (!job || key !== cancelBuildKey(job, idx) || (job.compiler ? !["queued", "running", "uploaded"].includes(job.status) : ["succeeded", "failed", "cancelled", "canceled"].includes(job.status.toLowerCase()))) return;
      if (job.compiler) {
        const cfg = currentConfig(), epoch = connectionEpoch;
        const result = await client.cancelCompilation(cfg, job.id);
        if (connectionEpoch !== epoch || appScope.signal.aborted || tokenField.value.trim() !== cfg.token || bearer !== cfg.token) return;
        state.builds[idx] = result;
        if (state.selectedBuildId === job.id && state.selectedBuildCompiler) state.compilerDetail = result;
      } else {
        await client.cancelBuild(currentConfig(), job.id);
        await refreshAll();
      }
      state.notice = `Cancellation requested for build ${job.id}.`;
      return;
    }
    if (key === "btn:export-bundle") {
      state.exportResult = null;
      const exported = await client.exportOrgBundle(currentConfig());
      if (appScope.signal.aborted) return;
      state.exportResult = exported;
      downloadBundle(exported);
      state.notice = `Exported bundle (${exported.checksum}).`;
      return;
    }
    if (key === "btn:download-bundle" && state.exportResult) downloadBundle(state.exportResult);
  }

  window.addEventListener(
    "pagehide",
    () => {
      connectionEpoch++;
      bearer = tokenField.value = "";
      tokenField.type = "password";
      state.bootstrapToken = null;
      reset();
      void host.dispose("pagehide");
    },
    { once: true },
  );

  window.addEventListener("pageshow", event => {
    if (event.persisted) location.reload();
  });

  // Serialize startup, semantic actions and native credential changes. Inert
  // also covers the final paint and any blur triggered by disabling inputs.
  async function dispatch(run: () => Promise<void>) {
    if (rootEl!.inert || appScope.signal.aborted) return;
    const epoch = connectionEpoch;
    state.busy = true;
    rootEl!.inert = true;
    try {
      const [request, paint] = await Promise.allSettled([run(), renderNow()]);
      if (request.status === "rejected") throw request.reason;
      if (paint.status === "rejected") throw paint.reason;
    } catch (err) {
      reset();
      state.error = err instanceof Error ? err.message : "Request failed";
    } finally {
      state.busy = false;
      if (connectionEpoch !== epoch || tokenField.value.trim() !== bearer) reset();
      if (!appScope.signal.aborted) {
        await renderNow();
        rootEl!.inert = false;
      }
    }
  }
  await dispatch(refreshAll);
  while (!appScope.signal.aborted) {
    const event = await surface.nextEvent();
    if (!event) break;
    await dispatch(() => handleEvent(event.key, event.type, event.value));
  }
}

if (typeof document !== "undefined") void main().catch((err) => {
  const root = document.getElementById("loop-cloud-root");
  if (root) {
    root.textContent = `Loop Cloud Dashboard failed to initialize: ${
      err instanceof Error ? err.message : String(err)
    }`;
  }
  console.error(err);
});
