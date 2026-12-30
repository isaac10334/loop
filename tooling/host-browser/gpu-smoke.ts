/** Bundle the public package root and run a trusted GPU fixture in actual Chrome. */
const replay = process.argv.includes('--replay');
const selective = process.argv.includes('--selective');
const entry = selective ? '../../experiments/browser-webgpu/selective.mjs' : replay ? '../../experiments/browser-webgpu/page.mjs' : 'gpu-page.mjs';
const build = await Bun.build({ entrypoints: [`${import.meta.dir}/${entry}`], target: 'browser', format: 'esm' });
if (!build.success || build.outputs.length !== 1) throw new AggregateError(build.logs, 'GPU browser build failed');
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
  switch (new URL(request.url).pathname) {
    case '/': return new Response('<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>GPU session smoke</title><script type="module" src="/app.js"></script>', { headers: { 'content-type': 'text/html' } });
    case '/app.js': return new Response(build.outputs[0]!, { headers: { 'content-type': 'text/javascript' } });
    default: return new Response('Not found', { status: 404 });
  }
} });
try {
  const chrome = Bun.spawn(['node', `${import.meta.dir}/gpu-chrome.mjs`, server.url.href, ...(selective ? ['--selective'] : replay ? ['--replay'] : [])], { stdout: 'inherit', stderr: 'inherit', stdin: 'ignore' });
  const code = await chrome.exited;
  if (code !== 0) throw Error(`Chrome GPU smoke exit ${code}`);
} finally {
  await server.stop(true);
}
