/** Static page bodies stay readable before any client runs. */
import { readFileSync } from 'node:fs';
import { pressMarkup, pressPreview } from './press/markup';
import { escapeHtml } from './render';
import { labMarkup } from './labs/markup';
import { renderPromptWizard } from './prompt-wizard';
import { distribution } from './distribution';

const source = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8');
export function home(base: URL) {
  return source('./index.html')
    .replaceAll('<!-- RELEASE -->',distribution.windows.tag)
    .replace('<!-- INSTALL -->',escapeHtml(distribution.windows.installCommand).replace('/loop/', '/<wbr>loop/<wbr>'))
    .replace('INSTALLER_URL',distribution.windows.installer)
    .replace('<!-- PRESS -->',pressPreview())
    .replace('<!-- RELAY -->',() => labMarkup('relay','./'))
    .replace('<!-- AGENT_PROMPT_WIZARD -->',renderPromptWizard(base.href).replace('id="agent-setup"',''));
}
export const experiments = {
  press: 'Optical press', code: 'Code editor', relay: 'Tide relay', transform: 'Rosette plotter',
  author: 'Source desk', studio: 'Studio', counter: 'Browser counter', gears: 'Gears',
} as const;
export function playground() {
  const press = pressMarkup('../',`<div class="intro-copy">
    <h2>Optical press</h2><p>Swap image processors while the host keeps the drawing and your prints. Both implement the same interface using trusted TypeScript and Canvas 2D.</p>
    <p>Print once with each screen to compare the wings. Open the press to test what each processor can read.</p>
    <a href="https://github.com/isaac10334/loop/tree/main/site/press">Source ↗</a> · <a href="../blog/loop-kit-0-2-0/">Run a swap in Bun →</a></div>`);
  const sections: Record<keyof typeof experiments, string> = {
    press, code: `<div class="calculator"></div>`,
    relay: labMarkup('relay'), transform: labMarkup('transform'),
    author: `<h2>Source desk</h2><p>Start with a built-in sketch. To fork a specific release, <a href="../marketplace/">open its Marketplace page</a>.</p><div data-appearance></div><div id="loop-workbench-root" class="loop-market" data-root="../" data-view="author"></div>`,
    studio: `<h2>Capability Studio</h2><p>Switch the process drawing the points. Revoke compute, then restore it. This local example uses Loop UI and a WebGPU or Canvas 2D display. <a href="https://github.com/isaac10334/loop/tree/main/site/studio">Source ↗</a></p><div id="loop-studio-root" class="loop-surface-mount"></div>`,
    counter: `<div class="field-note"><div><h2>Browser counter</h2><p>Increment by five, stop the application and start again. The count returns to zero because the new instance acquired a fresh provider.</p><a href="../docs/quickstart.html">Make your own counter →</a></div><div class="app-window"><iframe title="Live Loop Kit browser counter" src="../docs/_demo/index.html" loading="lazy"></iframe><a href="../docs/_demo/index.html">Open in its own tab ↗</a></div></div>`,
    gears: `<div class="field-note"><div><h2>The old sign</h2><p>Our original kinetic wordmark. Turn the wheel by hand or use the arrow keys. An illustration, independent of the Loop runtime.</p><div data-appearance></div></div>${source('./kinetic.html')}</div>`,
  };
  return `<main id="main" class="launch lab" tabindex="-1"><h1>Playground</h1>
    <nav class="specimens" aria-label="Examples">${Object.entries(experiments).map(([id,label])=>`<a href="?example=${id}#${id}" data-example="${id}">${label}</a>`).join('')}</nav>
    <noscript>Examples need JavaScript to run. You can still read the instructions and source below.</noscript>
    ${Object.entries(sections).map(([id,body])=>`<section id="${id}" data-lab="${id}">${body}</section>`).join('')}
  </main>`;
}
