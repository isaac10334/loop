import { join } from 'node:path';
import type { IdentityProvider, Invitation } from './contracts';
import { createAuth } from './server';

const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Loop Cloud · Sign in</title><link rel="stylesheet" href="/browser.css">
<script type="module" src="/browser.js"></script></head>
<body><main id="app"></main></body></html>`;

/** Loopback only. No registry, operator routes, filesystem serving or proxy. */
export async function serve(provider: IdentityProvider, invitation: Invitation, port = 8791) {
  const origin = `http://localhost:${port}`;
  const auth = createAuth({ provider, origin, invitations: [invitation] });
  const build = await Bun.build({ entrypoints: [join(import.meta.dir, 'browser.ts')], target: 'browser', env: 'disable' });
  if (!build.success || build.outputs.length !== 1) throw new Error('Could not build sign-in UI');
  const css = await Bun.file(join(import.meta.dir, 'browser.css')).text();
  const assets = new Map<string, [BodyInit, string]>([
    ['/', [page, 'text/html; charset=utf-8']],
    ['/browser.js', [build.outputs[0], 'text/javascript']],
    ['/browser.css', [css, 'text/css']],
  ]);
  return Bun.serve({
    hostname: '127.0.0.1', port, development: false, maxRequestBodySize: 1024, idleTimeout: 30,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.headers.get('host') !== `localhost:${port}` || url.origin !== origin) return new Response(null, { status: 403 });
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
}
