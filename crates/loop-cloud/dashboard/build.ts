import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const ENTRY = "crates/loop-cloud/dashboard/app.ts";
const OUT_HTML = "crates/loop-cloud/assets/dashboard.html";

const css = `
:root {
  color-scheme: dark;
  --bg: #0a0d12;
  --surface: #11161f;
  --surface-2: #171e2b;
  --border: #253042;
  --border-bright: #34445d;
  --text: #e4eaf3;
  --muted: #8b9bb4;
  --accent: #38bdf8;
  --accent-dim: rgba(56, 189, 248, 0.14);
  --ok: #34d399;
  --danger: #f87171;
  --danger-dim: rgba(248, 113, 113, 0.14);
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
  --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}

* {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

#loop-cloud-root {
  min-height: 100vh;
  background:
    radial-gradient(circle at 12% 0%, rgba(56, 189, 248, 0.08), transparent 42%),
    linear-gradient(180deg, #0a0d12 0%, #0d1118 100%);
}

[data-layout="column"] {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

[data-layout="row"] {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

[data-loop-key="app:root"] {
  max-width: 1240px;
  margin: 0 auto;
  padding: 20px 24px 48px;
  gap: 16px;
}

[data-loop-key="header:bar"] {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 16px 18px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
}

[data-loop-key="header:top"] {
  justify-content: space-between;
  border-bottom: 1px solid var(--border);
  padding-bottom: 12px;
}

[data-loop-key="header:title"] {
  font-family: var(--mono);
  font-weight: 700;
  font-size: 15px;
  letter-spacing: 0.12em;
  color: var(--accent);
}

[data-loop-key="header:subtitle"] {
  font-size: 12px;
  color: var(--muted);
}

[data-loop-key^="status:ok:"] {
  font-family: var(--mono);
  font-size: 12px;
  padding: 4px 10px;
  border-radius: 4px;
  background: rgba(52, 211, 153, 0.12);
  border: 1px solid rgba(52, 211, 153, 0.38);
  color: var(--ok);
}

[data-loop-key^="status:err:"] {
  font-family: var(--mono);
  font-size: 12px;
  padding: 4px 10px;
  border-radius: 4px;
  background: var(--danger-dim);
  border: 1px solid rgba(248, 113, 113, 0.42);
  color: var(--danger);
}

[data-loop-key="header:controls"] {
  justify-content: space-between;
  padding-top: 4px;
}

[data-loop-key^="lbl:"] {
  font-family: var(--mono);
  font-size: 11px;
  letter-spacing: 0.08em;
  color: var(--muted);
}

input, select {
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 6px 10px;
  font-family: var(--mono);
  font-size: 12px;
  outline: none;
  transition: border-color 0.15s ease;
}

input:focus, select:focus {
  border-color: var(--accent);
}

#loop-cloud-root #dashboard-token {
  width: min(240px, 100%);
}

[data-loop-key="input:project"] {
  width: 120px;
}

button {
  background: var(--surface-2);
  color: var(--text);
  border: 1px solid var(--border-bright);
  border-radius: 5px;
  padding: 6px 12px;
  font-family: var(--mono);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

button:hover:not(:disabled) {
  background: #1f293b;
  border-color: var(--accent);
}

button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

[data-loop-key="btn:connect"],
[data-loop-key="btn:preview-component"],
[data-loop-key="btn:export-bundle"] {
  background: var(--accent-dim);
  border-color: rgba(56, 189, 248, 0.45);
  color: var(--accent);
}

[data-loop-key^="btn:cancel-build:"] {
  background: var(--danger-dim);
  border-color: rgba(248, 113, 113, 0.45);
  color: var(--danger);
  padding: 4px 9px;
}

[data-loop-key="banner:error"] {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--danger);
  background: var(--danger-dim);
  border: 1px solid rgba(248, 113, 113, 0.35);
  border-radius: 5px;
  padding: 8px 12px;
}

[data-loop-key="banner:notice"] {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--ok);
  background: rgba(52, 211, 153, 0.1);
  border: 1px solid rgba(52, 211, 153, 0.3);
  border-radius: 5px;
  padding: 8px 12px;
}

[data-loop-key="tabs:bar"] {
  border-bottom: 1px solid var(--border);
  padding-bottom: 10px;
  gap: 8px;
}

[data-loop-key^="tabs:btn:"] {
  background: transparent;
  border: 1px solid transparent;
  color: var(--muted);
  padding: 7px 14px;
}

[data-loop-key^="tabs:btn:"]:hover:not(:disabled) {
  color: var(--text);
  background: var(--surface);
  border-color: var(--border);
}

[data-loop-key^="tabs:btn:"][data-loop-key$=":active"] {
  background: var(--surface-2);
  border-color: var(--accent);
  color: var(--accent);
}

[data-loop-key="app:main"] {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 18px;
  min-height: 420px;
}

[role="table"] {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: 6px;
  overflow: hidden;
  background: var(--bg);
}

[role="row"] {
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
  justify-content: space-between;
  cursor: pointer;
  transition: background 0.12s ease;
}

[role="row"]:last-child {
  border-bottom: none;
}

[role="row"]:hover,
[role="row"]:focus-visible {
  background: var(--surface-2);
  outline: none;
}

[data-loop-key^="panel:"] {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 14px;
  margin-top: 6px;
}

[data-loop-key$=":title"],
[data-loop-key$=":count"],
[data-loop-key="grants:header"] {
  font-family: var(--mono);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: var(--text);
}

[data-loop-key="preview:output"],
[data-loop-key="build-logs:body"],
[data-loop-key="export:json-preview"] {
  font-family: var(--mono);
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
  background: #07090d;
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 10px 12px;
  color: #cbd5e1;
  max-height: 320px;
  overflow-y: auto;
}

output {
  font-family: var(--mono);
  font-size: 12px;
}

[data-loop-key="comp:toolbar"],
[data-loop-key="builds:toolbar"],
[data-loop-key="lineage:header"],
[data-loop-key="comp-detail:header"] {
  justify-content: space-between;
}

#loop-cloud-root { overflow-wrap: anywhere; }
#loop-cloud-root * { min-width: 0; }
#loop-cloud-root input:not([type="checkbox"]) { width: min(168px, 100%); }
#loop-cloud-root input[type="checkbox"] { width: 22px; height: 22px; accent-color: var(--accent); }
#loop-cloud-root :focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
[data-loop-key$=":id"], [data-loop-key$=":digest"], [data-loop-key^="lineage:node:id:"] {
  font: 12px/1.6 var(--mono);
  color: #b2c5dd;
}
[data-loop-key="comp-detail:header"] [data-loop-key="comp-detail:title"] { margin-right: auto; }
[data-loop-key^="comp:row:"] > span:first-child { flex: 1 1 230px; }
[data-loop-key^="comp:row:"] > span:last-child { flex: 0 1 130px; text-align: right; }
[data-loop-key="preview:title"] { color: var(--accent); }
[data-loop-key="preview:output"] { white-space: pre-wrap; }
@media (max-width: 650px) {
  [data-loop-key="app:root"] { padding: 10px; }
  [data-loop-key="app:main"], [data-loop-key="header:bar"] { padding: 12px; }
  [data-loop-key^="comp:row:"] > span:last-child { text-align: left; }
  [data-loop-key="header:org-group"], [data-loop-key="header:auth-group"] { width: 100%; }
  #loop-cloud-root input:not([type="checkbox"]), #loop-cloud-root #dashboard-token { width: 100%; }
}
@media (prefers-reduced-motion: reduce) {
  #loop-cloud-root * { transition: none; }
}

[data-loop-key^="grant:name:"] { flex: 1 1 0; }
[data-loop-key^="grant:row:"] input { flex: none; }
[data-loop-key^="grant:row:"] {
  padding: 8px 12px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--surface);
  justify-content: space-between;
}
`.trim();

async function build() {
  const result = await Bun.build({
    entrypoints: [ENTRY],
    target: "browser",
    format: "esm",
    minify: true,
  });

  if (!result.success) {
    for (const log of result.logs) {
      console.error(log);
    }
    throw new Error("Bun.build failed for Loop Cloud Dashboard");
  }

  const output = result.outputs[0];
  if (!output) {
    throw new Error("Bun.build produced no output artifact");
  }

  const js = (await output.text()).replace(/<\/script/gi, "<\\/script");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Loop Cloud Dashboard</title>
  <style>${css}</style>
</head>
<body>
  <div id="loop-cloud-root"></div>
  <script type="module">${js}</script>
</body>
</html>
`;

  const outPath = resolve(OUT_HTML);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, html, "utf8");

  const bytes = Buffer.byteLength(html, "utf8");
  const jsBytes = Buffer.byteLength(js, "utf8");
  console.log(
    `Generated ${OUT_HTML} (${bytes} bytes total; ${jsBytes} bytes minified ESM JS)`,
  );
}

await build();
