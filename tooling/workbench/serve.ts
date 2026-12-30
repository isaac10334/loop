/** Explicit local development host. The launch URL carries a private session fragment. */
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openSession, type Configuration } from './session.js';
import { openProviders } from './providers.js';
import { moonbitRoutes } from './moonbit.js';

import { connectCompiler, type CompilerAccess } from './cloud.js';

export async function serve(config: Configuration, port = 0, access?: CompilerAccess) {
  const cloud=access && connectCompiler(access);
  const moonbit = await moonbitRoutes();
  const handle = await openSession(config);
  const build = await Bun.build({ entrypoints: [resolve(import.meta.dir, '../../examples/workbench/app.ts')], target:'browser', naming:'[name].[ext]' });
  if (!build.success) throw new AggregateError(build.logs);
  const worker = await Bun.build({entrypoints:[resolve(import.meta.dir,'../workbench-guests/worker.ts')],target:'browser'});
  if (!worker.success) throw new AggregateError(worker.logs);
  const providers = openProviders(config,access?.paired===true ? cloud?.layout : undefined);
  const token = randomBytes(32).toString('hex');
  const headers = { 'cache-control':'no-store', 'content-security-policy':"default-src 'none'; connect-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'", 'referrer-policy':'no-referrer', 'x-content-type-options':'nosniff' };
  const server = Bun.serve({ hostname:'127.0.0.1', port, maxRequestBodySize:1024*1024, idleTimeout:60,
    async fetch(request, host) {
      const url = new URL(request.url);
      if (request.headers.get('host') !== host.url.host) return new Response(null,{status:403});
      if (request.method === 'GET') {
        const editor = moonbit(url);
        if (editor) return editor;
        if (url.pathname === '/') return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Loop Workbench</title><link rel="stylesheet" href="/app.css"><body><main></main><script type="module" src="/app.js"></script></body></html>`, {headers:{...headers,'content-type':'text/html;charset=utf-8'}});
        if (url.pathname==='/guest-worker.js') return new Response(worker.outputs[0],{headers:{...headers,'content-type':'text/javascript','content-security-policy':"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'"}});
        const asset = build.outputs.find(file=>file.path === `.${url.pathname}`);
        if (asset) return new Response(asset,{headers:{...headers,'content-type':asset.type}});
      }
      if (request.method !== 'POST' || url.pathname !== '/operation' || request.headers.get('origin') !== host.url.origin || request.headers.get('authorization') !== `Bearer ${token}` || request.headers.get('content-type') !== 'application/json') return new Response(null,{status:403});
      try {
        const command=await request.json();
        if (command.op==='cloud') {
          if (!cloud) throw Error('Compiler access is not enabled');
          return Response.json(await cloud(command,request.signal),{headers});
        }
        const result=command.op==='provider' ? await providers(command) : await handle(command);
        if (command.op==='inspect' && result && typeof result==='object') {
          return Response.json({...result,compiler:!!cloud},{headers});
        }
        return Response.json(result,{headers});
      }
      catch(error) { return Response.json({error:String(error)},{status:409,headers}); }
    },
  });
  return {url:`${server.url.href}#${token}`, async dispose(){ await server.stop(true); await handle({op:'cancel'}); await Promise.all([handle.join(),providers.close()]); }};
}

if (import.meta.main) {
  const file = Bun.argv[2];
  if (!file) throw Error('Expected path to a trusted local session configuration');
  const access = Bun.argv[4]==='--compiler-stdin'
    ? await Bun.stdin.json().catch(()=>{throw Error('Expected private compiler access JSON on stdin');})
    : undefined;
  const host = await serve(await Bun.file(file).json(), Number(Bun.argv[3] ?? 0), access);
  console.log(`Open privately: ${host.url}`);
  await new Promise<void>(resolve => process.once('SIGINT', () => resolve()));
  await host.dispose();
}
