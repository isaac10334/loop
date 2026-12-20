import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Ledger } from './ledger.js';
import { listen, type Assets } from './server.js';
import type { Role } from './grants.js';

async function prepare() {
  const here = import.meta.dir;
  const assets: Assets = new Map();
  // The optional controls bundle is trusted application code with full page
  // access. Only the local operator can pin it. Never accept a path from a guest.
  const controls = process.env.SPILLWAY_INSPECTOR,
    pin = process.env.SPILLWAY_INSPECTOR_SHA256;
  if (controls || pin) {
    if (!controls || !pin || !/^[0-9a-f]{64}$/.test(pin)) throw Error('E_INSPECTOR_PIN');
    const source = Bun.file(controls);
    if (source.size > 1024 * 1024) throw Error('E_INSPECTOR_SIZE');
    const bytes = new Uint8Array(await source.arrayBuffer());
    if (bytes.length > 1024 * 1024 || Bun.SHA256.hash(bytes, 'hex') !== pin) throw Error('E_INSPECTOR_PIN');
    assets.set('/controls.js', {
      data: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      type: 'text/javascript; charset=utf-8',
    });
  }
  for (const entry of ['main', 'history']) {
    const result = await Bun.build({
      entrypoints: [join(here, `${entry}.ts`)],
      target: 'browser',
      format: 'esm',
      splitting: false,
    });
    if (!result.success || result.outputs.length !== 1) throw new Error('E_BROWSER_BUILD');
    assets.set(`/${entry}.js`, {
      data: await result.outputs[0]!.text(),
      type: 'text/javascript; charset=utf-8',
    });
  }
  for (const [url, path, type] of [
    ['/', 'index.html', 'text/html'],
    ['/ui.css', 'ui.css', 'text/css'],
    ['/timeline', 'timeline.html', 'text/html'],
    ['/timeline.css', 'timeline.css', 'text/css'],
    ['/material.css', 'material.css', 'text/css'],
    ['/inspector.css', 'inspector.css', 'text/css'],
    ['/kernel.wgsl', '../../crates/loop-cli/src/game_host/scene_gpu/atlas/pages.wgsl', 'text/plain'],
  ] as const)
    assets.set(url, { data: await Bun.file(join(here, path)).text(), type: `${type}; charset=utf-8` });
  if (controls)
    assets.get('/')!.data = assets
      .get('/')!
      .data.replace('<html lang="en">', '<html lang="en" data-inspector>');
  return assets;
}

export async function start(
  path: string,
  previous: number,
  world?: string,
  boundary?: import('./rules.js').Boundary,
) {
  const assets = await prepare();
  return listen({ path, previous, world, boundary }, assets);
}

async function reviewed(file: string) {
  const source = Bun.file(file);
  if (source.size > 4096) throw Error('Policy file exceeds 4096 bytes');
  return source.json();
}

if (import.meta.main) {
  const [, , path, out, previous, world, proposal, ...extra] = process.argv;
  if (extra.length) throw Error('Unexpected arguments');
  if (path && out === 'preview' && previous && !world && !proposal) {
    const { reference } = await import('./rules.js');
    console.log(
      JSON.stringify(Ledger.preview(path, previous === 'original' ? reference(1) : await reviewed(previous))),
    );
    process.exit(0);
  }
  if (path && out === 'inspect') {
    console.log(JSON.stringify(Ledger.inspect(path)));
    process.exit(0);
  }
  if (!path || !out || !previous || !/^\d+$/.test(previous) || !!world !== Number(previous) > 0)
    throw new Error('usage: owner.ts database new-private-file previous-generation [world]');
  // Check the output destination before taking ownership. No live credentials
  // in process arguments, dev-server logs, or query parameters.
  const { openSync, closeSync } = await import('node:fs');
  const fd = openSync(out, 'wx', 0o600);
  let service: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const plan = proposal ? await reviewed(proposal) : undefined;
    if (proposal && (!plan?.boundary || !world)) throw Error('Expected the reviewed preview and world');
    if (proposal && JSON.stringify(Ledger.preview(path, plan.boundary.flow)) !== JSON.stringify(plan))
      throw Error('E_PREVIEW: regenerate and review the full impact before switching');
    service = await start(path, Number(previous), world, plan?.boundary);
    const tickets = await Promise.all(
      (['bank', 'quay', 'watch'] as Role[]).map((role) => service!.invite(role)),
    );
    writeFileSync(fd, JSON.stringify({ bank: tickets[0], quay: tickets[1], watch: tickets[2] }));
  } catch (e) {
    await service?.close();
    throw e;
  } finally {
    closeSync(fd);
  }
  const owner = service;
  console.log(JSON.stringify({ origin: owner.origin, world: owner.world, generation: owner.generation }));
  // Only the operator's inherited stdin can issue or revoke a seat. Each new
  // invitation goes to a new private file, never stdout or the request log.
  const commands = createInterface({ input: process.stdin });
  let serial = 0;
  void (async () => {
    for await (const command of commands) {
      const match = /^(renew|revoke) (bank|quay|watch)$/.exec(command);
      if (!match) continue;
      const role = match[2] as Role;
      try {
        if (match[1] === 'revoke') await owner.revoke(role);
        else {
          const next = openSync(`${out}.${++serial}`, 'wx', 0o600);
          try {
            writeFileSync(next, JSON.stringify({ [role]: await owner.invite(role) }));
          } finally {
            closeSync(next);
          }
        }
        console.log(JSON.stringify({ command: match[1], role, serial }));
      } catch {
        console.error('Seat update failed. Check ownership and output path.');
      }
    }
  })();
  const stop = async () => {
    clearTimeout(timeout);
    commands.close();
    await owner.close();
  };
  const timeout = setTimeout(stop, 60 * 60 * 1000);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
