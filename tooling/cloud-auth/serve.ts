import { join } from 'node:path';
import type { IdentityProvider, Invitation } from './contracts';
import { createAuth } from './server';
import { DeskStore } from './desk';

const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Loop Cloud · Project desk</title><link rel="stylesheet" href="/browser.css">
<script type="module" src="/browser.js"></script></head>
<body><main id="app"></main></body></html>`;

/** Loopback only. No operator routes, filesystem serving or general proxy. */
export async function serve(provider: IdentityProvider, invitations: Invitation[], port: number, databasePath: string,
  github?: import('./pairing').GitHubOptions, registry?: import('./private-registry').RegistryOptions) {
  const origin = `http://localhost:${port}`;
  const build = await Bun.build({ entrypoints: [join(import.meta.dir, 'browser.ts')], target: 'browser', env: 'disable' });
  if (!build.success || build.outputs.length !== 1) throw new Error('Could not build sign-in UI');
  const css = await Bun.file(join(import.meta.dir, 'browser.css')).text();
  const assets = new Map<string, [BodyInit, string]>([
    ['/', [page, 'text/html; charset=utf-8']],
    ['/browser.js', [build.outputs[0], 'text/javascript']],
    ['/browser.css', [css, 'text/css']],
  ]);
  const desk = new DeskStore(databasePath);
  try {
    const auth = createAuth({ provider, origin, invitations, desk, github, registry });
    const server = Bun.serve({
      hostname: '127.0.0.1', port, development: false, maxRequestBodySize: registry ? 704 * 1024 : github ? 256 * 1024 : 1024, idleTimeout: 90,
      async fetch(request) {
        const url = new URL(request.url);
        if (request.headers.get('host') !== `localhost:${port}` || url.origin !== origin) return new Response(null, { status: 403 });
        const upload = registry && (url.pathname === '/api/registry' || url.pathname === '/api/registry/execute');
        const limit = github && url.pathname === '/api/github/webhook' ? 256 * 1024 : 1024;
        if ((github || registry) && !upload && request.method === 'POST' &&
            (await request.clone().arrayBuffer()).byteLength > limit) return new Response(null, { status: 413 });
        const asset = request.method === 'GET' && assets.get(url.pathname);
        const response = asset ? new Response(asset[0], { headers: { 'Content-Type': asset[1] } }) : await auth.fetch(request);
        response.headers.set('Cache-Control', 'no-store');
        response.headers.set('Referrer-Policy', 'no-referrer');
        response.headers.set('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        response.headers.set('X-Content-Type-Options', 'nosniff');
        response.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
        return response;
      },
      error: () => new Response(null, { status: 500 }),
    });
    return {
      async stop(force = false) {
        await server.stop(force);
        desk.close();
      },
    };
  } catch (error) {
    desk.close();
    throw error;
  }
}
