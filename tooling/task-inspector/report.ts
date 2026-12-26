/** Replay a reviewed catalog diagnostic. The request cannot select tools, files or placement. */
import { canonicalHostJson } from '@loop-kit/host';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect, type Task } from './inspector';
import { catalog, native, readKit } from './kit';
import { serve } from './main';
import { bindPlan } from './plan';

const digest = (value: string) => new Bun.CryptoHasher('sha256').update(value).digest('hex');
export function review(tasks: Task[], panel: string, sha256: string, expected: string) {
  return {format:'loop-catalog-check-v1', catalog:digest(canonicalHostJson(tasks)), panel, sha256, expected};
}

export async function report(loop: string, root: string, kit: string, request: ReturnType<typeof review>, placement: string) {
  if (placement !== 'wasmtime' && placement !== 'chrome-worker') throw Error('E_REPORT_PLACEMENT');
  const tasks = await catalog(loop, root);
  const {panel, sha256, expected} = request;
  if (typeof expected !== 'string' || canonicalHostJson(request) !== canonicalHostJson(review(tasks,panel,sha256,expected)))
    throw Error('E_REPORT_STALE');
  const cache = await mkdtemp(join(tmpdir(), 'loop-report-'));
  try {
    const pins = await readKit(kit, cache);
    const entry = pins.entries.find(p => p.name === panel);
    if (!entry || entry.children || entry.sha256 !== sha256) throw Error('E_REPORT_PIN');
    let output: string;
    if (placement === 'wasmtime') {
      const app = await inspect(tasks, bindPlan(pins.headless, pins.entries.map(p => native(loop,p)), 'headless'));
      try { output = await app.select(panel); } finally { await app.dispose(); }
    } else {
      const server = await serve(tasks, pins);
      try {
        const child = Bun.spawn(['node', join(import.meta.dir,'chrome.mjs'), server.url, '--report', panel], {stderr:'inherit'});
        const [code, text] = await Promise.all([child.exited, new Response(child.stdout).text()]);
        if (code) throw Error('E_REPORT_BROWSER');
        output = JSON.parse(text);
      } finally { await server.close(); }
    }
    if (output !== expected) throw Error('E_REPORT_OUTPUT');
    return {placement, planId:(placement === 'wasmtime' ? pins.headless : pins.browser).planId,
      requestSha256:digest(canonicalHostJson(request)), output, outputSha256:digest(output)};
  } finally { await rm(cache, {recursive:true, force:true}); }
}

if (import.meta.main) {
  const [loop, root, kit, file, placement, ...extra] = process.argv.slice(2);
  if (!loop || !root || !kit || !file || !placement || extra.length)
    throw Error('Usage: bun tooling/task-inspector/report.ts LOOP ROOT KIT.json REQUEST.json wasmtime|chrome-worker');
  console.log(JSON.stringify(await report(loop, root, kit, await Bun.file(file).json(), placement)));
}
