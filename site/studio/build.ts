/** Bundle the Flagship Loop Capability Studio for browser delivery. */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function buildStudio(outDir: string): Promise<{ readonly outPath: string; readonly bytes: number }> {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, "app.ts")],
    target: "browser",
    format: "esm",
    minify: true,
  });
  if (!built.success) {
    throw new AggregateError(built.logs, "Studio bundle failed");
  }
  const artifact = built.outputs[0];
  if (!artifact) {
    throw new Error("Studio build produced no output artifact");
  }
  const text = await artifact.text();
  await mkdir(outDir, { recursive: true });
  const outPath = join(outDir, "studio.js");
  await writeFile(outPath, text);
  return { outPath, bytes: new TextEncoder().encode(text).byteLength };
}

if (import.meta.main) {
  const outDir = process.argv[2] ?? join(import.meta.dir, "dist");
  const result = await buildStudio(outDir);
  console.log(`Built ${result.outPath} (${result.bytes} bytes)`);
}
