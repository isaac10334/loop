/** These fixed local links also work if the browser bundle never arrives. */
import { examples } from './gallery.js';

export function marketplaceMarkup(root = '../'): string {
  return `<section id="cloud-workbench" class="loop-market" aria-labelledby="workbench-title">
    <div class="market-head"><h1 id="workbench-title">Marketplace</h1>
      <p>Run a browser example, edit a local copy of a project or verify a Component from your own registry.</p>
    </div>
    <div data-appearance></div>
    <div id="loop-workbench-root" data-root="${root}">
      <div class="market-static">${examples.map(({ id, title, summary }) => `
        <a href="${root}playground/?example=${id}${id === 'press' ? '&amp;screen=halftone&amp;register=0' : ''}">
          <span class="market-print" data-print="${id}"></span>
          <strong>${title}</strong>${summary}
        </a>`).join('')}
      </div>
      <noscript>Enable JavaScript to search, switch registries and run the examples.</noscript>
    </div>
  </section>`;
}
