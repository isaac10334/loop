import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const digest = (body: string) => createHash('sha256').update(body).digest('base64');

/** Only this static editor can create blob workers. It needs no session or RPC. */
export async function moonbitRoutes() {
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, '../../examples/workbench/moonbit.ts')],
    target: 'browser', naming: 'app.[ext]',
  });
  if (!build.success) throw new AggregateError(build.logs);
  const assets = new Map<string, { body: string; type: string }>();
  const integrity: Record<string, string> = {};
  function add(path: string, type: string, body: string) {
    assets.set(path, { body, type });
    integrity[path] = 'sha256-' + digest(body);
  }
  for (const name of ['app.js', 'app.css']) {
    const file = build.outputs.find(output => output.path === './' + name);
    if (!file) throw Error('Missing MoonBit editor asset ' + name);
    add('/moonbit/' + name, file.type, await file.text());
  }
  add('/moonbit/', 'text/html;charset=utf-8', `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>MoonBit · Loop Workbench</title>
<link rel="stylesheet" href="./app.css" integrity="${integrity['/moonbit/app.css']}">
<body><main></main><script type="module" src="./app.js" integrity="${integrity['/moonbit/app.js']}"></script></body></html>`);

  const policy = "default-src 'none'; style-src 'self'; script-src 'self' blob: 'wasm-unsafe-eval'; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  const worker = await Bun.file(resolve(import.meta.dir, 'moonbit-sw.js')).text();
  const manifest = JSON.stringify(integrity);
  const version = digest(policy + manifest + worker);
  assets.set('/moonbit/sw.js', {
    type: 'text/javascript',
    body: `const integrity = ${manifest}, version = "${version}";\n${worker}`,
  });
  return (url: URL) => {
    const asset = assets.get(url.pathname);
    if (!asset || url.search) return;
    return new Response(asset.body, { headers: {
      'content-type': asset.type,
      'cache-control': 'no-store',
      'content-security-policy': url.pathname === '/moonbit/sw.js'
        ? "default-src 'none'; connect-src 'self'" : policy,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    } });
  };
}
