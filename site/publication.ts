/** Verify the composed public output, including machine exports, against the same finite catalog. */
import { readdir } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { DocPage } from './content';
import { pageHref } from './render';
import { sourceName } from './exports';
import { pressAssets, bundles } from './destinations';
import { editorFiles } from './workbench/editor-build';
import { prints } from './workbench/prints';
export async function verifyPublication(root: string, pages: readonly DocPage[], base: URL, namedFiles: readonly string[]): Promise<void> {
  const expected = new Set([...Object.keys(prints).map(id => `assets/print-${id}.svg`),
    ...editorFiles, ...namedFiles, ...pressAssets, ...Object.keys(bundles).map(name=>'assets/'+name), 'assets/press.css', 'assets/film.css', 'assets/secondary.css', 'assets/labs.css', 'assets/marketplace.css', 'favicon.svg', 'assets/kinetic-gear.svg', 'assets/loop-display.woff2', 'assets/Space-Grotesk-LICENSE.txt', 'assets/loop-sans.woff2', 'assets/landing.css', 'assets/DM-Sans-LICENSE.txt', 'assets/studio.js', 'assets/workbench.js', 'install.ps1', 'llms.txt', 'sitemap.xml',
    'docs/_assets/docs.css', 'docs/_assets/docs.js', 'docs/search-index.json', 'docs/build-receipt.json', 'docs/support.json',
    'docs/_demo/index.html', 'docs/_demo/app.js', 'docs/_demo/build-receipt.json',
    ...pages.flatMap(page => ['docs/' + pageHref(page.id), 'docs/_source/' + sourceName(page.id)])]);
  const files: string[] = [];
  async function walk(path = ''): Promise<void> {
    for (const entry of await readdir(join(root, path), { withFileTypes: true })) {
      const name = posix.join(path, entry.name);
      if (entry.isDirectory()) await walk(name); else if (entry.isFile()) files.push(name); else throw Error('Unexpected public output entry: ' + name);
    }
  }
  await walk();
  if (files.length !== expected.size || files.some(file => !expected.has(file))) throw Error('Public output differs from the publication allowlist');
  const forbidden = /(?:\bLK-\d+\b|\b[A-Z]:[\\/]+(?:Users|src|worktrees|repos|workspace|projects|temp)[\\/]|ENGINEERING_PLAN|docs\/development-alpha|agent-prompts|execution-plan|TickTick)/;
  for (const file of files.filter(file => /\.(html|md|txt|json|xml|js|css|svg|ps1)$/.test(file))) {
    const text = await Bun.file(join(root, file)).text();
    if (forbidden.test(text)) throw Error('Internal working material leaked into ' + file);
    if (file.endsWith('.md') || file === 'llms.txt') {
      for (const [, href] of text.matchAll(/\]\((https?:\/\/[^\s)]+)\)/g)) {
        const url = new URL(href!);
        if (url.origin === base.origin && url.pathname.startsWith(base.pathname)) {
          const local = decodeURIComponent(url.pathname.slice(base.pathname.length)) + (url.pathname.endsWith('/') ? 'index.html' : '');
          if (!expected.has(local)) throw Error(`Machine export ${file} links to absent public output ${local}`);
        }
      }
    }
  }
  console.log(`Verified ${files.length} allowlisted public artifacts and machine-export links`);
}
