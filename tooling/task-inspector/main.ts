/** Offline task catalog inspector. The operator selects a trusted candidate and reviewed kit. */
import { bindPlan } from './plan';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { inspect, type Task } from './inspector';
import { catalog, native, prepare, readKit } from './kit';

export async function serve(tasks: Task[], pins: Awaited<ReturnType<typeof readKit>>) {
  const dir = import.meta.dir;
  const build = await Bun.build({ entrypoints: ['browser', 'worker', 'parent-worker'].map(k => join(dir, k + '.ts')), target: 'browser', format: 'esm' });
  if (!build.success) throw new AggregateError(build.logs);
  const kit = JSON.stringify({ tasks, plan:pins.browser, panels: await prepare(pins.entries) });
  const files = new Map<string, Blob>([['/', Bun.file(join(dir, 'index.html'))], ['/kit.json', new Blob([kit], {type:'application/json'})]]);
  for (const file of build.outputs) files.set('/' + file.path.split(/[\\/]/).at(-1), file);
  const token = '/' + crypto.randomUUID();
  const server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch(request): Response {
    const url = new URL(request.url);
    const file = files.get(url.pathname.slice(token.length));
    if (!file || !url.pathname.startsWith(token + '/') || url.host !== server.url.host) return new Response(null, {status:404});
    return new Response(file, {headers:{'cache-control':'no-store', 'referrer-policy':'no-referrer', 'x-frame-options':'DENY'}});
  }});
  return { url: new URL(token + '/', server.url).href, close: () => server.stop(true) };
}

if (import.meta.main) {
  const [loop, root, path, mode] = process.argv.slice(2);
  if (!loop || !root || !path || mode && mode !== '--browser') throw Error('Usage: bun tooling/task-inspector/main.ts LOOP ROOT KIT.json [--browser]');
  const cache = await mkdtemp(join(tmpdir(), 'loop-panels-'));
  try {
    const tasks = await catalog(loop, root);
    const pins = await readKit(path, cache);
    if (mode) {
      const server = await serve(tasks, pins);
      console.log(server.url);
      await new Promise<void>(done => process.once('SIGINT', () => done()));
      await server.close();
    } else {
      const inspector = await inspect(tasks, bindPlan(pins.headless, pins.entries.map(pin => native(loop, pin)), 'headless'));
      try {
        console.log('Plan:', pins.headless.planId);
        console.table(tasks);
        console.log('select <name> · rollback · refresh · status · quit', inspector.snapshot());
        for await (const line of createInterface({ input: process.stdin })) {
          if (line === 'quit') break;
          try {
            if (line === 'status') console.log(inspector.snapshot());
            else if (line === 'rollback') console.log(await inspector.rollback());
            else if (line === 'refresh') console.log(await inspector.handle()());
            else if (line.startsWith('select ')) console.log(await inspector.select(line.slice(7)));
            else throw Error('Unknown command');
          } catch (error) { console.error(String(error)); }
        }
      } finally { await inspector.dispose(); }
    }
  } finally { await rm(cache, {recursive:true, force:true}); }
}
