/**
 * Portable browser shell asset-pinning and shared CLI/dev plugin wiring helpers.
 * Never performs ambient filesystem I/O or relaxes SHA-256 integrity verification.
 */
import type { HostPlugin } from "@loop-kit/host";

export interface BrowserAsset {
  /** Project-relative regular file, captured and pinned by the CLI evaluator. */
  readonly source: string;
  /** Portable output basename used to serve this exact asset. */
  readonly path: string;
  /** Lowercase SHA-256 of the source bytes. */
  readonly sha256: string;
}

/** Unpinned browser asset declaration used as input to deterministic digest sync. */
export interface BrowserAssetDeclaration {
  readonly source: string;
  readonly path: string;
  readonly sha256?: string;
}

/** Deterministic, versioned browser asset pin manifest importable by `loop.config.ts`. */
export interface BrowserAssetManifest {
  readonly version: 1;
  readonly assets: readonly BrowserAsset[];
}

export interface BrowserAssetDrift {
  readonly source: string;
  readonly path: string;
  readonly expected: string | null;
  readonly actual: string;
}

const reservedAssetPaths = new Set([
  "index.html",
  "app.js",
  "component-worker.js",
  "build-receipt.json",
]);
const MAX_ASSETS = 16;
const MAX_ASSET_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

function assertPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.getOwnPropertySymbols(value).length
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!descriptor.enumerable || !("value" in descriptor)) {
      throw new TypeError(`Invalid ${label}: accessor ${key} forbidden`);
    }
  }
  return value as Record<string, unknown>;
}

function validateAssetSourceAndPath(
  source: unknown,
  path: unknown,
  index: number,
  seenSource: Set<string>,
  seenPath: Set<string>,
): { source: string; path: string } {
  if (
    typeof source !== "string" ||
    !source ||
    source.startsWith("/") ||
    source.includes("\\") ||
    source.includes(":") ||
    source.includes("\0") ||
    source.split("/").some((part) => !part || part === "." || part === "..") ||
    /^[a-zA-Z]:/.test(source)
  ) {
    throw new TypeError(`Invalid browser asset source ${index}`);
  }
  if (
    typeof path !== "string" ||
    path.length > 120 ||
    !/^[a-z][a-z0-9.-]*$/.test(path) ||
    reservedAssetPaths.has(path) ||
    path.endsWith(".") ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(path)
  ) {
    throw new TypeError(`Invalid browser asset path ${index}`);
  }
  if (seenSource.has(source)) throw new TypeError(`Duplicate browser asset source ${source}`);
  if (seenPath.has(path)) throw new TypeError(`Duplicate browser asset path ${path}`);
  seenSource.add(source);
  seenPath.add(path);
  return { source, path };
}

/** Validate and detach pinned browser assets; byte pinning is enforced by the CLI/verifier. */
export function validateBrowserAssets(input: readonly BrowserAsset[]): BrowserAsset[] {
  if (!Array.isArray(input) || input.length > MAX_ASSETS) {
    throw new TypeError("Browser kit accepts at most 16 assets");
  }
  const seenSource = new Set<string>();
  const seenPath = new Set<string>();
  return input.map((asset, index) => {
    const obj = assertPlainObject(asset, `browser asset ${index}`);
    if (
      Object.keys(obj).length !== 3 ||
      Object.keys(obj).some((key) => !["source", "path", "sha256"].includes(key))
    ) {
      throw new TypeError(`Invalid browser asset ${index}`);
    }
    const { source, path } = validateAssetSourceAndPath(
      obj.source,
      obj.path,
      index,
      seenSource,
      seenPath,
    );
    const sha256 = obj.sha256;
    if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new TypeError(`Invalid browser asset SHA-256 ${index}`);
    }
    return { source, path, sha256 };
  });
}

/** Validate a version-1 browser asset pin manifest (e.g. imported from `loop.assets.json`). */
export function validateBrowserAssetManifest(value: unknown): BrowserAssetManifest {
  const obj = assertPlainObject(value, "browser asset manifest");
  if (
    Object.keys(obj).some((key) => !["version", "assets"].includes(key)) ||
    obj.version !== 1 ||
    !Array.isArray(obj.assets)
  ) {
    throw new TypeError("Expected browser asset manifest v1");
  }
  const assets = validateBrowserAssets(obj.assets as BrowserAsset[]);
  return Object.freeze({ version: 1 as const, assets: Object.freeze(assets) });
}

/**
 * Deterministically compute SHA-256 digests for declared browser assets via injected I/O.
 * Enforces the same path, count, and byte-size budgets (32 MiB/asset, 64 MiB total) as the CLI.
 */
export async function syncBrowserAssetDigests(
  declarations: readonly BrowserAssetDeclaration[],
  readBytes: (source: string) => Promise<Uint8Array>,
  sha256: (bytes: Uint8Array) => string | Promise<string>,
): Promise<{
  readonly manifest: BrowserAssetManifest;
  readonly changed: boolean;
  readonly drifted: readonly BrowserAssetDrift[];
}> {
  if (!Array.isArray(declarations) || declarations.length > MAX_ASSETS) {
    throw new TypeError("Browser kit accepts at most 16 assets");
  }
  const seenSource = new Set<string>();
  const seenPath = new Set<string>();
  const assets: BrowserAsset[] = [];
  const drifted: BrowserAssetDrift[] = [];
  let total = 0;

  for (let index = 0; index < declarations.length; index++) {
    const obj = assertPlainObject(declarations[index], `browser asset declaration ${index}`);
    if (Object.keys(obj).some((key) => !["source", "path", "sha256"].includes(key))) {
      throw new TypeError(`Invalid browser asset declaration ${index}`);
    }
    const { source, path } = validateAssetSourceAndPath(
      obj.source,
      obj.path,
      index,
      seenSource,
      seenPath,
    );
    const previous = obj.sha256 === undefined ? null : String(obj.sha256);
    const bytes = await readBytes(source);
    if (bytes.byteLength > MAX_ASSET_BYTES) {
      throw new TypeError(`Browser asset exceeds 32 MiB: ${source}`);
    }
    total += bytes.byteLength;
    if (total > MAX_TOTAL_BYTES) {
      throw new TypeError("Browser assets exceed 64 MiB total");
    }
    const actual = await sha256(bytes);
    if (!/^[a-f0-9]{64}$/.test(actual)) {
      throw new TypeError(`Invalid computed SHA-256 for ${source}`);
    }
    if (previous !== actual) {
      drifted.push(Object.freeze({ source, path, expected: previous, actual }));
    }
    assets.push(Object.freeze({ source, path, sha256: actual }));
  }

  return {
    manifest: Object.freeze({ version: 1 as const, assets: Object.freeze(assets) }),
    changed: drifted.length > 0,
    drifted: Object.freeze(drifted),
  };
}

/**
 * Strictly verify that every declared browser asset matches its pinned SHA-256 digest.
 * Throws an `E_STALE_INPUT`-coded error if any asset drifted; never relaxes verification.
 */
export async function verifyBrowserAssetDigests(
  assets: readonly BrowserAsset[],
  readBytes: (source: string) => Promise<Uint8Array>,
  sha256: (bytes: Uint8Array) => string | Promise<string>,
): Promise<readonly BrowserAsset[]> {
  const validated = validateBrowserAssets(assets);
  const { manifest, drifted } = await syncBrowserAssetDigests(validated, readBytes, sha256);
  if (drifted.length) {
    const summary = drifted
      .map((d) => `${d.source} (expected ${d.expected ?? "none"}, actual ${d.actual})`)
      .join("; ");
    throw Object.assign(
      new Error(`Pinned browser assets drifted; re-sync digests before building: ${summary}`),
      { code: "E_STALE_INPUT", drifted },
    );
  }
  return manifest.assets;
}

/**
 * Shared CLI and dev browser plugin wiring helper.
 * Guarantees an optional `shell` plugin is ordered strictly `before` the `renderer`
 * plugin without duplicating ordering metadata across CLI and dev configs.
 */
export function composeBrowserPlugins(options: {
  readonly shell?: HostPlugin<"browser">;
  readonly renderer?: HostPlugin<"browser">;
  readonly plugins?: readonly HostPlugin<"browser">[];
}): readonly HostPlugin<"browser">[] {
  const result: HostPlugin<"browser">[] = [];
  if (options.shell) {
    const existingBefore = options.shell.before ?? [];
    const before =
      options.renderer && !existingBefore.includes(options.renderer.key)
        ? [...existingBefore, options.renderer.key]
        : existingBefore;
    result.push({
      ...options.shell,
      ...(before.length ? { before } : {}),
    });
  }
  if (options.renderer) {
    result.push(options.renderer);
  }
  if (options.plugins) {
    result.push(...options.plugins);
  }
  return result;
}
