/** Explicit build-time entrypoints, all beneath the same Pages directory. */
import { readFileSync } from 'node:fs';
import { home, playground, experiments } from './landing-content';
import { marketplaceMarkup } from './workbench/template';
import { blogPublication } from './blog';
import { topbar, searchDialog } from './shell';
import { escapeHtml as e } from './render';

export const pressAssets = [
  'film/0.png', 'film/1.png', 'film/2.png',
  'press/art/halftone.webp', 'press/art/engraving.webp', 'press/art/halftone-small.webp', 'press/art/engraving-small.webp',
  ...['bed','optics','dots','lines','throw','palm','latch','rams','shadow','poster'].map(name => `press/machine/${name}.webp`),
];
export const bundles = { 'story.js': 'blog/start.ts', 'press.js': 'press/start.ts', 'playground.js': 'playground.ts' };

// Browser history updates can request the icon for every register stop.
// Keep the tiny trusted site mark available when connectivity drops.
const icon = readFileSync(new URL('./favicon.svg',import.meta.url)).toString('base64');
function frame(root: string, title: string, description: string, head: string, body: string, styles: string[], scripts: string[]) {
  return `<!doctype html><html lang="en" data-theme="light"><head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${e(title)} · Loop Kit</title><meta name="description" content="${e(description)}">
    <script>try{if(localStorage.getItem('loop-docs-theme')==='dark')document.documentElement.dataset.theme='dark'}catch{}</script>
    <link rel="icon" href="data:image/svg+xml;base64,${icon}" type="image/svg+xml">
    <link rel="preload" href="${root}assets/loop-display.woff2" as="font" type="font/woff2" crossorigin>
    <link rel="stylesheet" href="${root}docs/_assets/docs.css">
    <link rel="stylesheet" href="${root}assets/landing.css">
    ${styles.map(style=>`<link rel="stylesheet" href="${root}assets/${style}.css">`).join('')}
    ${head}
    <script type="module" src="${root}docs/_assets/docs.js"></script>
    ${scripts.map(script=>`<script type="module" src="${root}assets/${script}.js"></script>`).join('')}
  </head><body class="publication" data-docs-root="${root}docs/">
    ${topbar(root, root+'docs/index.html', false)}
    ${body}
    <footer class="colophon"><a href="${root}">Loop Kit</a><a href="${root}docs/installation.html">Install</a>
      <a href="${root}docs/reference/support.html">Support matrix</a><a href="${root}#agent-setup">Agent setup</a>
      <a href="${root}llms.txt">llms.txt</a><a href="${root}blog/rss.xml">RSS</a>
      <a href="${root}playground/?example=gears" aria-label="Turn the original Loop gears">⚙</a>
    </footer>${searchDialog()}</body></html>`;
}
export function destinations(base: URL) {
  const blog = blogPublication(base);
  const canonical = (path: string) => `<link rel="canonical" href="${e(new URL(path,base).href)}">`;
  const files: Record<string,string> = {
    'index.html': frame('./','Build apps, games and services','Loop Kit is a toolkit for Rust and TypeScript. Build with WebAssembly Components, control access to resources and swap implementations behind typed interfaces.',
      canonical('') + `<meta property="og:image" content="${e(new URL('press/machine/poster.webp',base).href)}">` +
      ['bed','optics','dots','lines'].map(pass=>`<link rel="preload" as="image" fetchpriority="low" href="press/machine/${pass}.webp">`).join(''),
      home(base),['press','secondary','film'],['press']),
    'marketplace/index.html': frame('../','Marketplace','Browse runnable examples or inspect your own registry.',canonical('marketplace/'),
      `<main id="main" tabindex="-1">${marketplaceMarkup()}</main>`,['marketplace'],['workbench']),
    'playground/index.html': frame('../','Playground','Try a Loop Kit example in your browser.',canonical('playground/'),
      playground(),['press','labs','marketplace','secondary'],['playground']),
    ...blog.files,
  };
  for (const page of blog.pages) {
    const story = page.href !== 'blog/';
    files[page.path] = frame(story ? '../../' : '../',page.title,page.description,page.head,page.body,story ? ['press','film'] : [],story ? ['story'] : []);
  }
  const search = [
    { title:'Marketplace', group:'Explore', href:'../marketplace/', text:'marketplace search browse connect self-hosted registry components fork release' },
    ...Object.entries(experiments).map(([key,title])=>({ title, group:'Playground', href:`../playground/?example=${key}`, text:`playground ${title} ${key}`.toLowerCase() })),
    ...blog.pages.map(({title,href,text})=>({title, group:'Blog', href:`../${href}`, text:text.toLowerCase()})),
  ];
  return { files, search, routes:['','marketplace/','playground/',...blog.pages.map(page=>page.href)] };
}
