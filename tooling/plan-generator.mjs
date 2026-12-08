/**
 * Generic source-manifest loader & snapshot generator supporting nested relative paths
 * (`loop.sources.json` or `loop.package.json`) while rejecting traversal, escapes,
 * symlinks, and case collisions. Zero downstream product coupling.
 */
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { createSourceSnapshot, validateSourceManifest } from "@loop-kit/workspace";

/** Resolve a validated relative path inside `root`, rejecting escapes and symlinks. */
async function resolveContainmentPath(root, relPath) {
  const realRoot = await realpath(resolve(root));
  const candidate = resolve(realRoot, relPath);
  const rel = relative(realRoot, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw Object.assign(new Error(`Path escapes root: ${relPath}`), { code: "E_CONFIG_ROOT" });
  }
  let current = realRoot;
  for (const part of rel.split(/[\\/]/)) {
    if (!part) continue;
    current = resolve(current, part);
    if ((await lstat(current)).isSymbolicLink()) {
      throw Object.assign(new Error(`Symlink rejected: ${relPath}`), { code: "E_CONFIG_ROOT" });
    }
  }
  if ((await realpath(candidate)) !== candidate) {
    throw Object.assign(new Error(`Aliased path rejected: ${relPath}`), { code: "E_CONFIG_ROOT" });
  }
  return candidate;
}

/**
 * Load and validate a `loop.sources.json` or `loop.package.json` manifest.
 * Supports nested relative paths (e.g. `src/scene/camera.ts`) and rejects traversal/escapes.
 */
export async function loadSourceManifest(root, manifestPath = "loop.sources.json") {
  const resolved = await resolveContainmentPath(root, manifestPath);
  const raw = JSON.parse(await readFile(resolved, "utf8"));
  return validateSourceManifest(raw);
}

/**
 * Generate a verified immutable `loop-source-v1` snapshot from a manifest containing
 * flat or nested relative paths.
 */
export async function generateSourceSnapshotFromManifest(root, manifestPath = "loop.sources.json") {
  const manifest = await loadSourceManifest(root, manifestPath);
  const files = {};
  for (const relPath of manifest.sourcePaths) {
    const abs = await resolveContainmentPath(root, relPath);
    files[relPath] = await readFile(abs, "utf8");
  }
  const snapshot = await createSourceSnapshot(files, manifest.dependencies ?? []);
  return { manifest, snapshot };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let root = process.cwd();
  let manifestPath = "loop.sources.json";
  let outPath;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--root" && args[i + 1]) root = resolve(args[++i]);
    else if (args[i] === "--manifest" && args[i + 1]) manifestPath = args[++i];
    else if (args[i] === "--out" && args[i + 1]) outPath = resolve(args[++i]);
    else {
      console.error(`Unknown argument: ${args[i]}`);
      process.exit(2);
    }
  }
  const result = await generateSourceSnapshotFromManifest(root, manifestPath);
  const json = `${JSON.stringify({ id: result.manifest.id, digest: result.snapshot.digest, files: Object.keys(result.snapshot.files) }, null, 2)}\n`;
  if (outPath) await writeFile(outPath, json, "utf8");
  else process.stdout.write(json);
}
