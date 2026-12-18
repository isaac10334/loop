import { socket } from './job';

function stage(root: string, part: 'preview' | 'bench') {
  return `<div class="press-stage">
          <img class="press-poster" src="${root}press/machine/poster.webp" width="1080" height="972" fetchpriority="high" alt="An optical press with a moth slide, a removable screen under the lens and a two-ink print emerging from the rollers.">
          <div class="press-model" aria-hidden="true"></div>
          ${part === 'preview' ? `<div class="press-dock">
            <div class="press-tools" data-controls="preview"></div>
            <a data-try href="playground/?example=press">Playground →</a>
          </div>` : '<div class="press-tools" data-controls="bench"></div>'}
        </div>`;
}

export function pressPreview() {
  return `<div class="press press-preview" data-press data-preview data-root="./" role="group" aria-label="Live TypeScript example: optical press">
    ${stage('./','preview')}
    <span data-message role="status">Optical press · <a href="blog/loop-kit-0-2-0/">Compare both proofs</a></span>
  </div>`;
}

export function pressMarkup(root: string, intro: string) {
  return `<section class="press" data-press data-root="${root}" aria-label="Nocturne optical printing press">
    <div class="press-hero">${intro}
      <div class="press-station">
        ${stage(root,'bench')}
        <div class="press-caption"><span data-recipe>Halftone · 2 inks</span><span data-message role="status">Still view · <a href="${root}blog/loop-kit-0-2-0/#proofs">Compare both prints</a></span><a hidden href="#proofs" data-drawer>Proofs ↓</a></div>
        <noscript>Enable JavaScript to print, or <a href="${root}blog/loop-kit-0-2-0/">compare both proofs</a>.</noscript>
      </div>
    </div>
    <div class="press-inside" tabindex="-1" hidden>
      <div><h2>The screen socket</h2><code>${socket.id}@${socket.version}</code>
      <p>Halftone and engraving fit the same interface. The host keeps the moth slide, ink settings and printed sheets. Fitting the socket grants no access to the extra wing detail.</p>
      <p>Try a mismatched screen. Then grant a read, read the detail, revoke access and try again.</p></div>
      <div><div data-controls="inspector"></div><div data-detail></div>
      <small>Local TypeScript services on <code>@loop-kit/host</code>. The host checks each read. No sandbox, file access or remote registry.</small></div>
    </div>
    <div class="press-work" id="proofs">
      <div class="press-settings"><h2>Proof drawer</h2>
        <p data-drawer-label>Print a sheet to keep it here. Change the screen and print again to compare.</p>
        <div data-controls="panel"></div><div data-link-fallback></div>
        <nav aria-label="Take this job elsewhere"><a data-shop href="${root}marketplace/?example=press">Find this screen ↗</a>
        <a data-back href="../">Back to homepage ↗</a> <a href="../docs/quickstart.html">Build your own app →</a></nav>
      </div>
      <div class="press-table" data-table><img loading="lazy" fetchpriority="low" src="${root}press/art/halftone-small.webp" width="500" height="400" alt="Nocturne, a two-ink moth under a crescent moon."></div>
    </div>
  </section>`;
}
