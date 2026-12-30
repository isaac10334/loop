import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { controls, Notice } from './controls';
import { TransportError } from './iroh';

async function assets() {
  const dir = import.meta.dir;
  const html = await Bun.file(join(dir, 'guide.html')).text();
  const bundled = Bun.file(join(dir, 'guide.js'));
  if (await bundled.exists()) return { html, script: await bundled.text() };
  const result = await Bun.build({ entrypoints: [join(dir, 'guide.ts')], target: 'browser' });
  if (!result.success || result.outputs.length !== 1) throw Error('Cannot prepare the guide');
  return { html, script: await result.outputs[0].text() };
}

export async function launch(app: ReturnType<typeof controls>, automated: boolean,
  embedded?: { html: string; script: string }) {
  const { html, script } = embedded ?? await assets();
  const key = randomBytes(32).toString('hex');
  const headers = {
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  };
  let stopping = false;
  let stopped = false;
  let lastSeen = Date.now();
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0, maxRequestBodySize: 65536, idleTimeout: 100,
    async fetch(request, host) {
      const deny = () => new Response(null, { status: 403 });
      const origin = host.url.origin;
      if (stopping || request.headers.get('host') !== host.url.host || request.headers.has('authorization')) return deny();
      if (request.method === 'GET') {
        if (request.url === origin + '/') return new Response(html, {
          headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
        });
        if (request.url === origin + '/guide.js') return new Response(script, {
          headers: { ...headers, 'Content-Type': 'text/javascript; charset=utf-8' },
        });
        return deny();
      }
      if (request.url !== origin + '/control' || request.method !== 'POST' ||
          request.headers.get('origin') !== origin || request.headers.has('cookie') ||
          request.headers.get('x-local-control') !== key ||
          request.headers.get('content-type') !== 'application/json') return deny();
      try {
        const { action, fields } = await request.json() as { action: string; fields: Record<string, string> };
        if (typeof action !== 'string' || !fields || typeof fields !== 'object' ||
            Object.values(fields).some(value => typeof value !== 'string')) return deny();
        lastSeen = Date.now();
        if (action === 'stop') stopping = true;
        const result = await app.request(action, fields);
        if (stopping && action === 'stop') setTimeout(shutdown, 150);
        return Response.json(result, { headers });
      } catch (error) {
        const message = error instanceof Notice || error instanceof TransportError
          ? error.message : 'Invalid request. Check the pairing code and run ID.';
        return Response.json({ error: message }, { status: 400, headers });
      }
    },
  });
  const url = server.url.href + '#' + key;
  // A closed tab can be restored with Ctrl+Shift+T. A forgotten hidden
  // controller must not retain a journal or listener indefinitely.
  const idle = setInterval(() => {
    if (Date.now() - lastSeen > 600_000) shutdown().catch(() => { process.exitCode = 1; });
  }, 30000);
  async function shutdown() {
    stopping = true;
    if (stopped) return;
    stopped = true;
    clearInterval(idle);
    await app.close();
    await server.stop(true);
    process.off('SIGINT', shutdown);
  }
  if (automated) {
    console.log(url);
  } else {
    // The launcher supplies no shell arguments from a peer or a page.
    const child = spawn(join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'rundll32.exe'),
      ['url.dll,FileProtocolHandler', url], { windowsHide: true, stdio: 'ignore' });
    child.once('error', shutdown);
    child.once('exit', code => { if (code !== 0) shutdown().catch(() => { process.exitCode = 1; }); });
  }
  process.once('SIGINT', shutdown);
}

export function options() {
  const [, , mode, binary] = process.argv;
  if (!['approved-network', 'loopback', 'test-loopback'].includes(mode)) throw Error('Choose a trial mode');
  return {
    binary: binary || join(import.meta.dir, 'paired_build.exe'),
    network: mode === 'approved-network', test: mode === 'test-loopback',
  };
}

if (import.meta.main) {
  const { binary, network, test } = options();
  await launch(controls(binary, network), test);
}
