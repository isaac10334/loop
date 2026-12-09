import { test, expect } from "bun:test";
import {
  browser,
  composeBrowserPlugins,
  createBrowserEntryLifecycle,
  semanticDom,
  syncBrowserAssetDigests,
  validateBrowserAssetManifest,
  verifyBrowserAssetDigests,
  type BrowserRuntime,
} from "../src/index.js";
import type { HostPlugin } from "@loop-kit/host";
const digest = "a".repeat(64);
const asset = (overrides: Record<string, unknown> = {}) => ({ source: "public/data.bin", path: "data.bin", sha256: digest, ...overrides });

test("browser assets are validated and copied into inert kit options", () => {
  const declared = asset();
  const kit = browser({ assets: [declared] });
  const options = kit.options as { assets?: typeof declared[] };
  expect(options.assets).toEqual([declared]);
  expect(options.assets?.[0]).not.toBe(declared);
  expect(() => browser({ assets: [asset({ source: "../outside" })] })).toThrow();
  expect(() => browser({ assets: [asset({ path: "index.html" })] })).toThrow();
  expect(() => browser({ assets: [asset(), asset({ source: "other.bin" })] })).toThrow();
  expect(() => browser({ assets: [asset({ sha256: "A".repeat(64) })] })).toThrow();
  expect(() => browser({ assets: Array.from({ length: 17 }, (_, i) => asset({ path: `file-${i}.bin` })) })).toThrow();
  const weird = Object.defineProperty({ source: "public/data.bin", path: "data.bin" }, "sha256", { enumerable: true, get() { throw new Error("getter executed"); } });
  expect(() => browser({ assets: [weird] as never })).toThrow();
});

test("deterministic asset-digest sync and strict verify catch drift without relaxing integrity (LK-60)", async () => {
  const store = new Map<string, Uint8Array>([
    ["shell/styles.css", new TextEncoder().encode("body { margin: 0; }\n")],
  ]);
  const sha = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const readBytes = async (source: string) => store.get(source)!;

  const synced = await syncBrowserAssetDigests([{ source: "shell/styles.css", path: "styles.css" }], readBytes, sha);
  expect(synced.changed).toBe(true);
  expect(synced.manifest.version).toBe(1);
  expect(validateBrowserAssetManifest(synced.manifest).assets[0]?.sha256).toBe(sha(store.get("shell/styles.css")!));

  // Verify passes while bytes match.
  await expect(verifyBrowserAssetDigests(synced.manifest.assets, readBytes, sha)).resolves.toHaveLength(1);

  // Editing asset without resyncing fails closed with E_STALE_INPUT.
  store.set("shell/styles.css", new TextEncoder().encode("body { margin: 8px; }\n"));
  await expect(verifyBrowserAssetDigests(synced.manifest.assets, readBytes, sha)).rejects.toMatchObject({ code: "E_STALE_INPUT" });

  // Re-sync updates deterministically and passes verify again.
  const resynced = await syncBrowserAssetDigests(synced.manifest.assets, readBytes, sha);
  expect(resynced.changed).toBe(true);
  await expect(verifyBrowserAssetDigests(resynced.manifest.assets, readBytes, sha)).resolves.toHaveLength(1);
});

test("composeBrowserPlugins orders shell before renderer consistently for CLI and dev (LK-60)", () => {
  const shell: HostPlugin<"browser"> = {
    apiVersion: 1,
    identity: { id: "example:plugin/shell", version: "0.1.0" },
    key: "shell",
    targets: ["browser"],
    runtime: [],
  };
  const renderer = semanticDom({ key: "dom", root: "#app" });
  const extra: HostPlugin<"browser"> = {
    apiVersion: 1,
    identity: { id: "example:plugin/extra", version: "0.1.0" },
    key: "extra",
    targets: ["browser"],
    runtime: [],
  };
  const composed = composeBrowserPlugins({ shell, renderer, plugins: [extra] });
  expect(composed.map((p) => p.key)).toEqual(["shell", "dom", "extra"]);
  expect(composed[0]?.before).toEqual(["dom"]);
});

test("createBrowserEntryLifecycle awaits disposal before relaunch and serializes concurrent restarts (LK-60)", async () => {
  const events: string[] = [];
  let seq = 0;
  const lifecycle = createBrowserEntryLifecycle(async (signal) => {
    const id = ++seq;
    events.push(`start:${id}`);
    return {
      signal,
      dispose: async () => {
        events.push(`dispose-begin:${id}`);
        await new Promise((r) => setTimeout(r, 15));
        events.push(`dispose-end:${id}`);
      },
    } as unknown as BrowserRuntime;
  });

  await lifecycle.start();
  expect(lifecycle.generation).toBe(1);

  // Two overlapping restart calls serialize cleanly: dispose-end:1 precedes start:2, dispose-end:2 precedes start:3.
  const [r1, r2] = await Promise.all([lifecycle.restart("first"), lifecycle.restart("second")]);
  expect(r1).toBeDefined();
  expect(r2).toBeDefined();
  expect(lifecycle.generation).toBe(3);
  expect(events).toEqual([
    "start:1",
    "dispose-begin:1",
    "dispose-end:1",
    "start:2",
    "dispose-begin:2",
    "dispose-end:2",
    "start:3",
  ]);

  await lifecycle.dispose("done");
  expect(lifecycle.runtime).toBeUndefined();
  expect(events.at(-1)).toBe("dispose-end:3");
});
