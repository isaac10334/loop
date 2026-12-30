import { join } from 'node:path';
import { watPlugin } from './wat-build';

export const editorFiles = ['playground/assemble.js', 'playground/preview.js', 'playground/offline.js'];
export async function buildEditor(root: string) {
  for (const name of ['assemble', 'preview']) {
    const result = await Bun.build({
      entrypoints: [join(import.meta.dir, name + '-worker.ts')],
      target: 'browser', format: 'esm', minify: true,
      define: { __dirname: JSON.stringify('/'), __filename: JSON.stringify('/typescript.js') },
      plugins: name === 'assemble' ? [watPlugin] : [],
    });
    if (!result.success || result.outputs.length !== 1) throw new AggregateError(result.logs, name);
    await Bun.write(join(root, 'playground', name + '.js'), result.outputs[0]!);
  }
  await buildOffline(root, []);
}

export async function buildOffline(root: string, additional: string[]) {
  const files = [...additional, './', './assemble.js', './preview.js', '../docs/_assets/docs.js', '../docs/_assets/docs.css',
    ...['landing.css','press.css','labs.css','marketplace.css','secondary.css','playground.js',
      'loop-sans.woff2','loop-display.woff2'].map(file => '../assets/' + file)];
  // Export the exact browser worker and VM inputs that belong to this build.
  const pins: Record<string, string> = {};
  for (const file of [...additional, './assemble.js', './preview.js']) {
    pins[file.slice(2)] = new Bun.SHA256().update(await Bun.file(join(root,'playground', file)).bytes()).digest('hex');
  }
  const index = join(root, 'playground/index.html');
  const html = (await Bun.file(index).text()).replace(/ data-tool-pins="[^"]*"/, '');
  await Bun.write(index, html.replace('class="calculator"',
    `class="calculator" data-tool-pins="${encodeURIComponent(JSON.stringify(pins))}"`));
  const versions = [];
  for (const file of files) {
    const path = join(root, 'playground', file === './' ? 'index.html' : file);
    versions.push(Bun.hash(await Bun.file(path).arrayBuffer()).toString(36));
  }
  const worker = await Bun.file(join(import.meta.dir, 'offline.js')).text();
  await Bun.write(join(root, 'playground/offline.js'),
    `const revision = "${versions.join('-')}-${Bun.hash(worker)}", files = ${JSON.stringify(files)};\n${worker}`);
}
