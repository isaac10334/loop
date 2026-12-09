/** Bundle public package roots and run LK-58/LK-59/LK-60 seams smoke in real headless Chrome. */
const build = await Bun.build({ entrypoints: [`${import.meta.dir}/seams-page.ts`], target: 'browser', format: 'esm' });
if (!build.success || build.outputs.length !== 1) throw new AggregateError(build.logs, 'Browser seams smoke build failed');
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    switch (new URL(request.url).pathname) {
      case '/':
        return new Response(
          '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>Loop browser seams smoke</title><div id="live-root"></div><div id="vp-root"></div><div id="restart-root"></div><script type="module" src="/app.js"></script>',
          { headers: { 'content-type': 'text/html' } },
        );
      case '/app.js':
        return new Response(build.outputs[0]!, { headers: { 'content-type': 'text/javascript' } });
      default:
        return new Response('Not found', { status: 404 });
    }
  },
});
try {
  const chrome = Bun.spawn(['node', `${import.meta.dir}/seams-chrome.mjs`, server.url.href], {
    stdout: 'inherit',
    stderr: 'inherit',
    stdin: 'ignore',
  });
  const code = await chrome.exited;
  if (code !== 0) throw Error(`Chrome browser seams smoke exit ${code}`);
} finally {
  await server.stop(true);
}
