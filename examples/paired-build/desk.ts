// Trusted, disposable forwarder for the public fixture. Only the signed body crosses the relay.
const port = process.argv[2];
if (process.argv.length !== 3 || (port !== 'off' && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535))) {
  throw Error('Pass the owner loopback port or off');
}
const bundle = await Bun.build({ entrypoints: [import.meta.dir + '/browser.ts'], target: 'browser' });
if (!bundle.success || bundle.outputs.length !== 1) throw Error('Cannot bundle browser client');
const script = await bundle.outputs[0].text();
const html = `<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Paired desktop build</title>
<style>
body{font:16px/1.5 system-ui;margin:3rem auto;max-width:46rem;padding:0 1rem;color:#172935}
input,pre,output{box-sizing:border-box;display:block;width:100%;padding:.7rem;font:15px/1.5 monospace}
pre,output{white-space:pre-wrap;overflow-wrap:anywhere;background:#eef4f8}
label,output{display:block;margin:1rem 0}button{font:inherit;padding:.4rem 1rem}
</style>
<h1>Paired desktop build</h1>
<p>Send this public pin to the desktop owner through a trusted channel. Confirm the desktop pin the same way.</p>
<label>Browser pin<input id="peer" readonly></label>
<label>Desktop pin<input id="owner" autocomplete="off" spellcheck="false"></label>
<h2>Review before sending</h2>
<pre id="review"></pre>
<p>This relay sees the request and result. Use only the public example.</p>
<button id="submit" disabled>Approve and build</button>
<h2>Recover a run</h2>
<label>Run ID<input id="run" autocomplete="off" spellcheck="false"></label>
<button id="inspect" disabled>Inspect run</button>
<output>Inspection does not submit a build.</output>
<p id="traffic"></p>
<script type="module" src="/browser.js"></script>`;

const max = 65536;
function reply(body: string, type: string) {
  return new Response(body, { headers: {
    'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  } });
}
const deny = () => new Response(null, { status: 403 });
const desk = Bun.serve({
  hostname: '127.0.0.1', port: 0, maxRequestBodySize: max,
  async fetch(request, server) {
    const host = '127.0.0.1:' + server.port;
    const { headers, method } = request;
    if (headers.get('host') !== host || headers.has('cookie') || headers.has('authorization')) return deny();
    const path = new URL(request.url).pathname;
    if (method === 'GET' && path === '/') return reply(html, 'text/html');
    if (method === 'GET' && path === '/browser.js') return reply(script, 'text/javascript');
    if (method !== 'POST' || path !== '/rpc' || headers.get('origin') !== 'http://' + host || port === 'off') return deny();
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/rpc', {
        method, body: await request.arrayBuffer(), credentials: 'omit', redirect: 'error',
        headers: { 'Accept-Encoding': 'identity' }, decompress: false, signal: AbortSignal.timeout(5000),
      });
      const length = Number(response.headers.get('content-length'));
      if (!response.ok || response.headers.has('content-encoding') || !length || length > max) {
        await response.body?.cancel();
        return deny();
      }
      return reply(await response.text(), 'text/plain');
    } catch {
      return deny();
    }
  },
});
console.log(JSON.stringify({ url: desk.url.href }));
