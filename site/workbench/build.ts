/**
 * Browser bundle builder for the Loop Cloud Component Marketplace & Dev Playground.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface BuildWorkbenchResult {
  readonly outFile: string;
  readonly bytes: number;
}

export async function buildWorkbench(outDir: string): Promise<BuildWorkbenchResult> {
  await mkdir(outDir, { recursive: true });
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "app.ts")],
    target: "browser",
    format: "esm",
    minify: true,
  });
  if (!result.success) {
    throw new AggregateError(result.logs, "Workbench browser build failed");
  }
  const output = result.outputs[0];
  if (!output) {
    throw new Error("Workbench browser build produced no output artifact");
  }
  const code = await output.text();
  const outFile = join(outDir, "workbench.js");
  await writeFile(outFile, code, "utf8");
  return { outFile, bytes: Buffer.byteLength(code, "utf8") };
}

if (import.meta.main) {
  const outDir = process.argv[2] ?? join(import.meta.dir, "../../target/workbench");
  const { outFile, bytes } = await buildWorkbench(outDir);
  console.log(`Built ${outFile} (${bytes} bytes)`);
}
