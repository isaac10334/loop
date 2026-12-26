/** Trusted local preparation. Only the operator names files; browsers receive immutable data. */
import { resolvePanels } from './plan';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { defaultTranslator } from '@polyengine/translator';
import { translationSha256 } from '@loop-kit/component-polyengine';
import type { Contribution, Task } from './inspector';

export type Pin = { name: string; path: string; sha256: string; children?: string[] };
export async function catalog(loop: string, root: string): Promise<Task[]> {
  const result = Bun.spawnSync([loop, 'task', 'list', '--root', root, '--json']);
  if (result.exitCode) throw Error(result.stderr.toString());
  const { tasks } = JSON.parse(result.stdout.toString()) as { tasks: Task[] };
  return tasks.map(({ id, provider, requested, unavailable }) => ({ id, provider, requested, unavailable }));
}

export async function readKit(path: string, cache: string) {
  const json = await Bun.file(path).text();
  const entries: Pin[] = JSON.parse(json);
  if (!Array.isArray(entries) || entries.length > 16) throw Error('E_PANEL_KIT');
  for (const entry of entries) {
    if (typeof entry.name !== 'string' || typeof entry.path !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256))
      throw Error('E_PANEL_KIT');
    const source = Bun.file(resolve(dirname(path), entry.path));
    if (source.size > 4 << 20) throw Error('E_PANEL_SIZE');
    const bytes = await source.bytes();
    if (new Bun.CryptoHasher('sha256').update(bytes).digest('hex') !== entry.sha256) throw Error(`E_PANEL_PIN: ${entry.name}`);
    entry.path = resolve(cache, entry.sha256 + '.wasm');
    await Bun.write(entry.path, bytes);
  }
  const hash = (data: string | Uint8Array) => new Bun.CryptoHasher('sha256').update(data).digest('hex');
  const sources = {config:hash(json), inspector:hash(await Bun.file(resolve(import.meta.dir,'inspector.ts')).bytes()),
    kit:hash(await Bun.file(resolve(import.meta.dir,'kit.ts')).bytes())};
  return {entries, headless:resolvePanels(entries,'headless',sources), browser:resolvePanels(entries,'browser',sources)};
}

export function native(loop: string, {name, path, sha256, children}: Pin): Contribution {
  return {name, sha256, children, async open(scope) {
    const grant = children ? ['--children', String(children.length)] : [];
    const child = spawn(loop, ['task', 'panel', path, '--sha256', sha256, ...grant], {stdio: ['pipe','pipe','pipe']});
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    let error = '';
    child.stderr.on('data', chunk => { error = (error + chunk).slice(-1024); });
    child.stdin.on('error', e => { error = e.message; });
    const closed = new Promise<void>(resolve => {
      child.once('error', e => { error = e.message; });
      child.once('close', () => resolve());
    });
    const stop = () => child.kill();
    scope.signal.addEventListener('abort', stop, {once: true});
    scope.defer(() => closed);
    let pending = false;
    return async counts => {
      if (pending) throw Error('E_PANEL_BUSY');
      pending = true;
      const timer = setTimeout(stop, 5000);
      try {
        child.stdin.write(JSON.stringify(counts) + '\n');
        const line = await lines.next();
        if (line.done) { await closed; throw Error(error || 'E_PANEL_STOPPED'); }
        return JSON.parse(line.value) as string;
      } finally { clearTimeout(timer); pending = false; }
    };
  }};
}

export async function prepare(entries: Pin[]) {
  const translator = await defaultTranslator();
  return Promise.all(entries.map(async ({name, path, sha256, children}) => {
    const bytes = await Bun.file(path).bytes();
    const translation = translator.translate(bytes);
    const {plan, adapters} = translation;
    return { name, children, bytes: Buffer.from(bytes).toString('base64'), plan,
      adapters: [...adapters].map(([key, bytes]) => [key, [...bytes]] as const),
      artifact: { sha256, worldDigest: plan.worldDigest, translationSha256: await translationSha256(translation) } };
  }));
}
export type Prepared = Awaited<ReturnType<typeof prepare>>[number];
