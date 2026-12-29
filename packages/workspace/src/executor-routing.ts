/** Compare host observations without acquiring tools, reading source or opening connections. */
import type { BuildRequest, Digest } from "./source.js";

/** Supported execution environments. A browser exposes a portable runtime, not the OS underneath. */
export type ToolHost = "x86_64-pc-windows-msvc" | "aarch64-pc-windows-msvc"
  | "x86_64-unknown-linux-gnu" | "aarch64-unknown-linux-gnu" | "x86_64-unknown-linux-musl"
  | "aarch64-apple-darwin" | "x86_64-apple-darwin" | "browser";

/** Trusted adapter's projection of the reviewed snapshot and recipe, including its resolved output. */
export interface ExecutorRequirements extends Pick<BuildRequest, "source" | "recipe" | "targetProfile"> {
  readonly toolchain: Digest;
  readonly toolHost: ToolHost;
  readonly sdk: string;
  readonly runtime: string;
  /** Required free working space in bytes. */
  readonly bytes: number;
}

/** One host-observed binding. Never take location, audience or inventory directly from a peer. */
export interface ExecutorOffer {
  readonly version: 1;
  readonly id: string;
  readonly location: "browser" | "local" | "paired";
  readonly host: string;
  readonly audience: string;
  readonly available: boolean;
  readonly freeBytes: number;
  /** Whole units in the host policy's currency. */
  readonly cost: number;
  readonly compiler: null | {
    readonly toolchain: Digest;
    readonly targetProfile: string;
    readonly sdk: string;
    readonly runtime: string;
  };
}

/** Host-owned admission limits. Pairing requires naming one specific candidate. */
export interface ExecutorPolicy {
  readonly trusted: readonly string[];
  readonly audiences: readonly string[];
  readonly maxCost: number;
  readonly paired?: string;
}

const hosts = new Set<string>(["x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc",
  "x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu", "x86_64-unknown-linux-musl",
  "aarch64-apple-darwin", "x86_64-apple-darwin", "browser"]);
const amount = (value: number) => Number.isSafeInteger(value) && value >= 0;
const name = (value: string) => typeof value === "string" && !!value.trim();
const digest = (value: string) => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);

/** Preview only. Compare one request with its independently reviewed inputs and current offers.
 * Eligible IDs are cheapest first, preserving input order for ties. Empty means stop.
 * Recheck observations and obtain separate authorization before committing any effects. */
export function routeExecutors(request: BuildRequest, task: ExecutorRequirements,
  policy: ExecutorPolicy, offers: readonly ExecutorOffer[]) {
  const eligible: ExecutorOffer[] = [];
  const excluded: { id: string; reasons: string[] }[] = [];
  const ids = new Set<string>();
  const duplicates = new Set<string>();
  for (const { id } of offers) {
    if (ids.has(id)) duplicates.add(id);
    ids.add(id);
  }
  for (const offer of offers) {
    const { id, compiler, location } = offer;
    const reasons: string[] = [];
    if (offer.version !== 1) reasons.push("unsupported-version");
    if (!name(id) || duplicates.has(id)) reasons.push("invalid-id");
    if (!["local", "browser", "paired"].includes(location)) reasons.push("unknown-location");
    if (location === "paired" && policy.paired !== id) reasons.push("paired-not-requested");
    if (offer.available !== true) reasons.push("unavailable");
    if (!policy.trusted.includes(id)) reasons.push("untrusted");
    if (!name(offer.audience) || !policy.audiences.includes(offer.audience)) reasons.push("source-audience");
    if (!amount(offer.freeBytes) || !amount(task.bytes) || offer.freeBytes < task.bytes) reasons.push("quota");
    if (!amount(offer.cost) || !amount(policy.maxCost) || offer.cost > policy.maxCost) reasons.push("cost");
    if (!digest(task.source) || request.source !== task.source) reasons.push("source");
    if (!digest(task.recipe) || request.recipe !== task.recipe) reasons.push("recipe");
    if (!(task.targetProfile === "browser-js" || task.targetProfile === "wasm32-wasip2"
      || (hosts.has(task.targetProfile) && task.targetProfile !== "browser"))
      || request.targetProfile !== task.targetProfile
      || (compiler && compiler.targetProfile !== task.targetProfile)) reasons.push("target");
    if (!hosts.has(offer.host) || !hosts.has(task.toolHost)) reasons.push("unknown-host");
    if (offer.host !== task.toolHost || (location === "browser" && offer.host !== "browser")) reasons.push("tool-host");
    if (!compiler) reasons.push("missing-compiler");
    else {
      if (!digest(task.toolchain) || compiler.toolchain !== task.toolchain) reasons.push("toolchain");
      if (!name(task.sdk) || compiler.sdk !== task.sdk) reasons.push("sdk");
      if (!name(task.runtime) || compiler.runtime !== task.runtime) reasons.push("runtime");
    }
    if (reasons.length) excluded.push({ id, reasons });
    else eligible.push(offer);
  }
  return { eligible: eligible.sort((a, b) => a.cost - b.cost).map(o => o.id), excluded };
}
