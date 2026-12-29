import { join } from 'node:path';
import { createHash } from 'node:crypto';

const build = await Bun.build({ entrypoints: [join(import.meta.dir, 'app.ts')], target: 'browser' });
if (!build.success) throw new AggregateError(build.logs);
const script = await build.outputs[0]!.text();
const html = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body { font: 17px/1.5 system-ui; background: #f4f6f9; color: #18334a; margin: 5vw auto; width: min(90%, 36rem) }
main { padding: 1.2rem; background: white; border-radius: 12px }
h1 { margin: 0 0 1rem; font-size: 1.6rem }
button { font: inherit; margin: .6rem .5rem 0 0; padding: .6rem .9rem; border: 0; border-radius: 6px; cursor: pointer; background: #125e65; color: white }
[data-loop-key="status"] { display: block }
button:disabled { opacity: .65 }
button:focus-visible { outline: 3px solid #ae4b02; outline-offset: 3px }
ol,textarea { display: block; width: 100%; height: 120px; box-sizing: border-box; overflow: auto; background: #f4f6f9; margin: 1rem 0 0; border: 1px solid #abc; padding: .8rem 2rem }
</style><main><h1></h1><section id="review" aria-label="Layout provider" aria-live="polite"></section></main>
<script type="module" src="/app.js"></script></html>`;
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch({ url }) {
  switch (new URL(url).pathname) {
    case '/app.js': return new Response(script, { headers: { 'Content-Type': 'text/javascript' } });
    case '/editor': case '/history': return new Response(html, { headers: { 'Content-Type': 'text/html' } });
    default: return new Response(null, { status: 404 });
  }
} });
console.log(server.url.href, createHash('sha256').update(script).digest('hex'));
if (Bun.argv.includes('--check')) {
  try {
    const child = Bun.spawn(['node', join(import.meta.dir, 'browser-check.mjs'), server.url.href, ...Bun.argv.slice(3)],
      { stdout: 'inherit', stderr: 'inherit' });
    process.exitCode = await child.exited;
  } finally { server.stop(true); }
}
