/** Detail frames describe only known local examples or the complete pinned review. */
import { h } from '@loop-kit/ui';
import { button, clipText, column, row, text } from './surface.js';
import type { Example, Listing } from './gallery.js';
import type { Release } from './registry.js';

import { recipeQuery, type Recipe } from '../press/job.js';
export function exampleQuery(example: Example, recipe: Recipe) {
  return `example=${example.id}` + (example.id === 'press' ? `&${recipeQuery(recipe)}` : '');
}
export function exhibit(example: Example, recipe: Recipe, zoomed = false) {
  const press = example.id === 'press';
  const plates = (['halftone', 'engraving'] as const).map(screen => {
    const label = screen === 'halftone' ? 'Halftone' : 'Engraving';
    return button(`plate:${screen}`, (screen === recipe.screen ? '✓  ' : '') + label, label);
  });
  return column('exhibit', button('back', '← All results'),
    row('example-title', text('detail-header', example.title), text('detail-kind', `${example.purpose} / Built-in`)),
    press ? row('plates', ...plates) : text(`art:local:${example.id}`, ''),
    ...(press ? [row('recipe', text('detail-recipe', `Choose a screen. These samples are aligned. Your print will use register ${recipe.register}.`),
      row('recipe-controls', button('loupe', zoomed ? 'Show full prints' : 'Zoom wings'), button('reset-recipe', 'Reset recipe')))] : []),
    column('example-description', text('detail-summary', example.input), text('detail-result', example.result),
      text('detail-deps', 'Runs locally in Playground with JavaScript. No registry, token or download required.')));
}

export interface Receipt { ok: boolean; code: string; summary: string; details: string }
/** Separate frame: a denial can repeat every grant in an already full review. */
export function outcome(receipt?: Receipt) {
  return column('outcome', ...(receipt ? [h('metric', {
    key: 'preview-receipt-badge', label: 'Preview result', tone: receipt.ok ? 'accent' : 'danger',
    text: `${receipt.code} — ${clipText(receipt.summary, 500)}`,
  })] : []));
}
export function review(item: Listing, origin: string | undefined, approvals: ReadonlySet<string>,
  authenticated: boolean, overBudget: boolean, resume = false) {
  const c = item.component!;
  if (overBudget || c.reviewBlocked) return column('review', button('back', '← All results'), text('review-blocked',
    `Release ${c.id} cannot be reviewed. ` + (overBudget ? 'The complete review exceeds the display budget.' : 'Check grant count, duplicate or ambiguous IDs, and label limits.')));
  const live = c.origin === 'cloud';
  const parent = (c as Release).parentDigest;
  const controls = c.capabilities.map((cap, i) => {
    const approved = approvals.has(cap);
    const action = approved ? 'Deny' : 'Approve';
    return row(`cap-row:${i}`, text(`cap-${approved ? 'approved' : 'denied'}:${i}`, `${cap}: ${approved ? 'APPROVED' : 'DENIED'}`),
      button(`cap-toggle:${i}`, action, `${action} ${cap}`));
  });
  const details = column('detail-meta',
    text('detail-origin', live ? `Registry · ${origin}` : 'Built-in source sketch · no Wasm binary'),
    text('detail-name', `${c.name}@${c.version}`),
    text('detail-wit', `${live ? 'Declared' : 'Example'} WIT world · ${c.witWorld}`),
    text('detail-sha', `${live ? 'Artifact' : 'Source'} SHA-256 · ${c.sha256}`),
    ...(parent ? [text('parent-sha', `Parent SHA-256 · ${parent}`)] : []),
    text('detail-dependencies', live ? 'Registry metadata does not include a dependency graph.' : 'The check uses substitute Loop providers for the requests below. It does not run this sketch.'),
    text('source-caption', live ? 'WIT source' : 'Source sketch'),
    text('detail-source', c.source.length > 3800 ? c.source.slice(0, 3700) + '\n… Full WIT available below.' : c.source || 'Not supplied by the publisher.'));
  return column('review', button('back', '← All results'),
    text('detail-header', item.title), text('detail-summary', live ? c.summary : item.summary),
    row('detail-columns', details, column('policy',
      text('policy-heading', c.capabilities.length ? 'Access requests' : 'No access requested'),
      text('policy-note', live ? 'Approvals reset after each preview. They don’t attach services. Inspection checks the header only. Execution runs an import-free Component with {}.' : 'Try the check before approving anything. A missing provider stops the preview.'),
      ...controls,
      row('detail-actions', button('run-preview-btn', live ? 'Run Sandboxed Preview' : 'Simulate grant check'),
        ...(live ? [button('fetch-btn', 'Fetch and verify bytes'),
          ...(authenticated ? [button('fork-registry-btn', 'Fork to registry')] : [])] :
          [button('fork-playground-btn', resume ? 'Resume in Playground' : 'Fork in Playground')])))));
}
