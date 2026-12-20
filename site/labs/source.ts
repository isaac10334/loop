import { readFileSync } from "node:fs";

// Bun expands the two literal calls at build time. No filesystem or fetch in the browser.
export function programSource(example: "relay" | "transform"): string {
  return readFileSync(new URL(`./${example}.ts`, import.meta.url), "utf8");
}
