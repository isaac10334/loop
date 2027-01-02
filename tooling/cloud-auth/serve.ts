import { join } from 'node:path';
import resinCss from '../../site/appearance/resin.css' with { type: 'text' };
import visualCss from '../../site/appearance/visual.css' with { type: 'text' };
import panelCss from '../../site/appearance/panel.css' with { type: 'text' };
import type { IdentityProvider, Invitation } from './contracts';
import { createAuth } from './server';
import { DeskStore } from './desk';

const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Loop Cloud · Project desk</title><link rel="stylesheet" href="/browser.css">
<script type="module" src="/browser.js"></script></head>
<body><div id="desk-card">
<header id="desk-brand">Loop Cloud<div id="appearance" data-host="desk"></div></header>
<main id="app"></main></div></body></html>`;

export interface DeskHttps { origin: string; certFile: string; keyFile: string }

// Native TLS behind private TCP forwarding. Derive nothing from Forwarded headers.
export function listener(port: number, https?: DeskHttps, supervised = false) {
  if (https === undefined) {
    if (supervised) throw Error('Supervised desk requires TLS');
    return { origin: `http://localhost:${port}` };
  }
  const url = new URL(https.origin);
  const validPort = supervised ? port === 8791 && !url.port && url.hostname.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname) : Number(url.port || '443') === port;
  if (url.protocol !== 'https:' || url.origin !== https.origin || !validPort ||
      !https.certFile || !https.keyFile) throw Error('Invalid private HTTPS listener');
  return { origin: url.origin, tls: { cert: Bun.file(https.certFile), key: Bun.file(https.keyFile) } };
}

async function buildBrowser() {
  const build = await Bun.build({ entrypoints: [join(import.meta.dir, 'browser.ts')], target: 'browser', env: 'disable' });
  if (!build.success || build.outputs.length !== 1) throw Error('Could not build sign-in UI');
  return build.outputs[0];
}

/** Loopback only. No operator routes, filesystem serving or general proxy. */
export async function serve(provider: IdentityProvider, invitations: Invitation[], port: number, databasePath: string,
  github?: import('./pairing').GitHubOptions, registry?: import('./private-registry').RegistryOptions, https?: DeskHttps,
  service?: import('./desk').ServiceState) {
  const supervised = !!service;
  const { origin, tls } = listener(port, https, supervised);
  const host = new URL(origin).host;
  // The service runs an immutable bundle. Never compile browser code in its credential context.
  const script = supervised ? await Bun.file(join(import.meta.dir, 'browser.js')).text() : await buildBrowser();
  if (!script) throw Error('Missing sign-in UI');
  // Embed the shared styles at build time so supervised hosts need no source checkout.
  const css = [await Bun.file(join(import.meta.dir, 'browser.css')).text(),
    await Bun.file(join(import.meta.dir, 'retry.css')).text(), visualCss, panelCss, resinCss].join('\n');
  const assets = new Map<string, [BodyInit, string]>([
    ['/', [page, 'text/html; charset=utf-8']],
    ['/browser.js', [script, 'text/javascript']],
    ['/browser.css', [css, 'text/css']],
  ]);
  const desk = new DeskStore(databasePath, service);
  try {
    if (service && registry) desk.requireProject(invitations[0], registry.orgId, registry.projectId);
    const auth = createAuth({ provider, origin, invitations, desk, github, registry });
    const server = Bun.serve({
      hostname: '127.0.0.1', port, tls, development: false, maxRequestBodySize: registry ? 704 * 1024 : github ? 256 * 1024 : 1024, idleTimeout: 90,
      async fetch(request) {
        const url = new URL(request.url);
        if (request.headers.get('host') !== host || url.origin !== origin) return new Response(null, { status: 403 });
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
