import { join } from 'node:path';
import { noticeFile, toolNotices } from './tool-notices';
import { watPlugin } from './wat-build';


export async function buildEditor(root: string) {
  const workers: string[] = [];
  const inputs: string[] = [];
  for (const name of ['assemble', 'preview', 'vm-host']) {
    const result = await Bun.build({
      entrypoints: [join(import.meta.dir, name + (name === 'vm-host' ? '-worker.js' : '-worker.ts'))],
      target: 'browser', format: 'esm', minify: true, metafile: true,
      banner: name === 'vm-host' ? '' : '/*! Modified by Loop for browser use. Licenses and changes in ../tool-notices.txt */',
      // Prevent the compiler's Node-only branches pulling in browser polyfills.
      define: { ...(name === 'preview' ? {require:'undefined'} : {}), __dirname: JSON.stringify('/'), __filename: JSON.stringify('/typescript.js') },
      plugins: name === 'assemble' ? [watPlugin] : [],
    });
    if (!result.success || result.outputs.length !== 1) throw new AggregateError(result.logs, name);
    inputs.push(...Object.keys(result.metafile!.inputs));
    const bytes = new Uint8Array(await result.outputs[0]!.arrayBuffer());
    const path = new Bun.SHA256().update(bytes).digest('hex') + '/' + name + '.js';
    workers.push(path);
    await Bun.write(join(root, 'playground', path), bytes);
  }
  await Bun.write(join(root, 'playground', noticeFile), await toolNotices(inputs));
  await buildOffline(root, workers);
  return [...workers, noticeFile, 'offline.js'].map(path => 'playground/' + path);
}

async function buildOffline(root: string, tools: string[]) {
  const files = ['./' + noticeFile, ...tools.map(name => './' + name), './', '../docs/_assets/docs.js', '../docs/_assets/docs.css',
    ...['landing.css','appearance.css','appearance.js','press.css','labs.css','marketplace.css','secondary.css','playground.js',
      'loop-sans.woff2','loop-display.woff2'].map(file => '../assets/' + file)];
  // Export the exact browser worker and VM inputs that belong to this build.
  const pins: Record<string, string> = {};
  for (const file of tools) {
    pins[file] = new Bun.SHA256().update(await Bun.file(join(root,'playground', file)).bytes()).digest('hex');
  }
  const index = join(root, 'playground/index.html');
  const html = (await Bun.file(index).text()).replace(/ data-tool-pins="[^"]*"/, '');
  await Bun.write(index, html.replace('class="calculator"',
    `class="calculator" data-tool-pins="${encodeURIComponent(JSON.stringify(pins))}"`));
  const integrity: Record<string,string> = {};
  for (const file of files) {
    const path = join(root, 'playground', file === './' ? 'index.html' : file);
    integrity[file] = 'sha256-' + new Bun.SHA256().update(await Bun.file(path).bytes()).digest('base64');
  }
  const worker = await Bun.file(join(import.meta.dir, 'offline.js')).text();
  await Bun.write(join(root, 'playground/offline.js'),
    `const revision = "${Bun.hash(JSON.stringify(integrity) + worker)}", integrity = ${JSON.stringify(integrity)};\n${worker}`);
}
