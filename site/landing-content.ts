/** Static page bodies stay readable before any client runs. */
import { readFileSync } from 'node:fs';
import { pressMarkup } from './press/markup';
import { labMarkup } from './labs/markup';
import { renderPromptWizard } from './prompt-wizard';
import { distribution } from './distribution';

const source = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8');
export function home(base: URL) {
  const intro = `<div class="intro-copy">
    <a class="release" href="blog/loop-kit-0-2-0/">Loop Kit ${distribution.windows.tag} <span>Release story ↗</span></a>
    <h1>Swap a part.<br><span>Keep the work.</span></h1>
    <p>Build apps and games from replaceable parts. With Loop Kit, your host decides what each part can use and keeps your work when you swap one out.</p>
    <div class="first-links"><a class="start" href="docs/quickstart.html">Get started <span>→</span></a><a href="#install">Install ↓</a></div>
    <p class="experiment">Try the press. Print the moth, swap the screen and print again.</p>
  </div>`;
  return source('./index.html').replace('<!-- PRESS -->',pressMarkup('./',intro))
    .replace('<!-- AGENT_PROMPT_WIZARD -->',renderPromptWizard(base.href).replace('id="agent-setup"',''));
}
export const experiments = {
  press: 'Optical press', relay: 'Tide relay', transform: 'Rosette plotter',
  author: 'Source desk', studio: 'Studio', counter: 'Browser counter', gears: 'Gears',
} as const;
export function playground() {
  const press = pressMarkup('../',`<div class="intro-copy">
    <h2>Optical press</h2><p>Print the moth with dots. Change to engraved lines, then pull another print. Compare the wings with the loupe.</p>
    <p>Both screens use the same drawing. Move the vermilion plate in the drawer; hit Align to bring it back.</p>
    <p>Runs locally with Canvas 2D and two trusted TypeScript providers. Nothing to install.</p>
    <a href="https://github.com/isaac10334/loop/tree/main/site/press">Source ↗</a> · <a href="../blog/loop-kit-0-2-0/">Run a swap in Bun →</a></div>`);
  const sections: Record<keyof typeof experiments, string> = {
    press,
    relay: labMarkup('relay'), transform: labMarkup('transform'),
    author: `<h2>Source desk</h2><p>Start with a built-in sketch. To fork a specific release, <a href="../marketplace/">open its Marketplace page</a>.</p><div id="loop-workbench-root" class="loop-market" data-root="../" data-view="author"></div>`,
    studio: `<h2>Capability Studio</h2><p>Switch the process drawing the points. Revoke compute, then restore it. This local example uses Loop UI and a WebGPU or Canvas 2D display. <a href="https://github.com/isaac10334/loop/tree/main/site/studio">Source ↗</a></p><div id="loop-studio-root" class="loop-surface-mount"></div>`,
    counter: `<div class="field-note"><div><h2>Browser counter</h2><p>Increment by five, stop the application and start again. The count returns to zero because the new instance acquired a fresh provider.</p><a href="../docs/quickstart.html">Make your own counter →</a></div><div class="app-window"><iframe title="Live Loop Kit browser counter" src="../docs/_demo/index.html" loading="lazy"></iframe><a href="../docs/_demo/index.html">Open in its own tab ↗</a></div></div>`,
    gears: `<div class="field-note"><div><h2>The old sign</h2><p>Our original kinetic wordmark. Turn the wheel by hand or use the arrow keys. An illustration, independent of the Loop runtime.</p></div>${source('./kinetic.html')}</div>`,
  };
  return `<main id="main" class="launch lab" tabindex="-1"><h1>Playground</h1>
    <nav class="specimens" aria-label="Examples">${Object.entries(experiments).map(([id,label])=>`<a href="?example=${id}#${id}" data-example="${id}">${label}</a>`).join('')}</nav>
    <noscript>Examples need JavaScript to run. You can still read the instructions and source below.</noscript>
    ${Object.entries(sections).map(([id,body])=>`<section id="${id}" data-lab="${id}">${body}</section>`).join('')}
  </main>`;
}
