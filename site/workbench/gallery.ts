/** Built-in examples and release discovery. Search is local, even for a live registry. */
import { h, type UiNode } from '@loop-kit/ui';
import { STATIC_CATALOG, type CatalogComponent } from './catalog.js';
import { releaseKey, type Release } from './registry.js';
import { button, clipText, column, row, text } from './surface.js';

export const examples = [
  { id: 'press', title: 'Optical press', purpose: 'Graphics',
    summary: 'Print a moth in dots or lines. Swap image processors without losing earlier results.',
    input: 'One illustration and two inks. The screen changes how each plate lays down ink.',
    result: 'Halftone breaks the shadows into dots. Engraving follows the same tones with fine lines.' },
  { id: 'relay', title: 'Tide relay', purpose: 'Events',
    summary: 'Cut one station off midstream. Replay the tide and see which readings it keeps.',
    input: 'Grant both stations access and send six readings. Revoke South, then replay twelve hours of simulated tides.',
    result: 'North ends up with 18 readings. South keeps its first six and receives no more.' },
  { id: 'transform', title: 'Rosette plotter', purpose: 'Data',
    summary: 'Turn two numbers into an intricate rosette. Take the result home as an SVG.',
    input: 'Try {"lobes":5,"twist":-4}. The plotter draws five lobes in 32 passes.',
    result: 'Change 5 to the string “five”. Validation stops the new pattern from replacing the last good print.' },
] as const;
export type Example = typeof examples[number];
const sketches = [
  ['Notes editor', 'Documents', 'Open a scratch note through a document provider.'],
  ['Semantic counter', 'Interface', 'Turn a number into a keyed metric for a Loop surface.'],
  ['Schema validator', 'Data', 'Check for a string ID before accepting a record.'],
  ['Remote relay', 'Events', 'Explore the proposed network requests. Transport unavailable here.'],
  ['Digest check', 'Data', 'Ask a store provider to verify a content digest.'],
] as const;
export interface Listing {
  /** UI key within one source; never the authority to act on a live release. */
  readonly key: string;
  readonly pin?: string;
  readonly title: string;
  readonly summary: string;
  readonly purpose: string;
  readonly kind: 'Example' | 'Sketch' | 'Release';
  readonly example?: Example;
  readonly component?: CatalogComponent;
}
export const local: readonly Listing[] = [
  ...examples.map(example => ({ ...example, key: example.id, kind: 'Example' as const, example })),
  ...STATIC_CATALOG.map((component, i) => {
    const [title, purpose, summary] = sketches[i]!;
    return { key: component.id, title, purpose, summary, kind: 'Sketch' as const, component };
  }),
];

export function listing(component: Release, origin: string): Listing {
  return { key: component.id, pin: releaseKey(origin, component), title: component.name, summary: `${component.org}/${component.project} · ${component.visibility}`,
    purpose: component.witWorld, component, kind: 'Release' };
}

export interface Filters { query: string; kind: string; purpose: string }
export const cleared: Filters = { query: '', kind: '', purpose: '' };
const pageSize = 30;
export function matches(item: Listing, { query, kind, purpose }: Filters): boolean {
  const c = item.component;
  if (purpose && item.purpose !== purpose) return false;
  if (kind === 'no-grants' ? !c || c.reviewBlocked || c.capabilities.length :
      kind === 'requests' ? !c?.capabilities.length : kind && item.kind !== kind) return false;
  const words = query.trim().toLowerCase().split(/\s+/);
  const haystack = [item.key, item.title, item.summary, item.purpose, item.kind, c?.witWorld, c?.version,
    c?.sha256, c?.capabilities.join(' '), item.key === 'press' ? 'halftone engraving' : ''].join(' ').toLowerCase();
  return words.every(word => haystack.includes(word));
}

function card(item: Listing, resume: boolean): UiNode {
  const { key, title, purpose, summary, component: c } = item;
  const live = item.kind === 'Release';
  const tag = live ? `${clipText(purpose, 32)} · ${clipText(c!.version, 20)}` :
    item.kind === 'Example' ? `${purpose}  /  Playground` : `${purpose}  /  ${resume ? 'Resume local draft' : 'Source sketch'}`;
  return column(`card:${key}`,
    text(`art:${live ? 'release' : 'local'}:${key}`, live ? `sha256  ${c!.sha256.slice(0, 12)}` : ''),
    text(`category:${key}`, tag),
    button(`open:${key}`, clipText(title.trim(), 68).trim() || '(unnamed)'),
    text(`summary:${key}`, clipText(summary, 130)),
    ...(c ? [text(`identity:${key}`, live ?
      c.reviewBlocked ? 'Review unavailable' : `${c.capabilities.length} requests · ${key.slice(0, 10)}` : c.name)] : []));
}

export function gallery(items: readonly Listing[], filters: Filters, page: number, live: boolean, drafts?: ReadonlySet<string>) {
  const filtered = items.filter(item => matches(item, filters));
  const first = page * pageSize;
  const shown = filtered.slice(first, first + pageSize);
  // The search field still covers all worlds if a live catalog has too many
  // distinct values to repeat as label + value in the 64 KiB semantic frame.
  const options = [...new Set(items.map(item => item.purpose).filter(v => v.length <= 256))].sort();
  const fitsPicker = options.length < 128 && new TextEncoder().encode(JSON.stringify(options)).length < 4096;
  const count = filtered.length > pageSize ? `${first + 1}–${first + shown.length} of ${filtered.length}` : `${filtered.length} / ${items.length}`;
  const kind = live ? [['', 'Any requests'], ['no-grants', 'No requests'], ['requests', 'Requests access']] :
    [['', 'All formats'], ['Example', 'Playground'], ['Sketch', 'Source sketches']];
  const empty = items.length ? 'No matches. Try a shorter search or clear the filters.' :
    'No visible releases. Public reads exclude private projects. Check the origin or reconnect with a scoped token.';
  const controls = row('search-bar',
    h('input', { key: 'search-input', label: 'Search by name, purpose or WIT world', value: filters.query }),
    ...(fitsPicker ? [h('select', { key: 'filter-purpose', label: live ? 'Filter by WIT world' : 'Purpose', value: filters.purpose,
      options: [{ value: '', label: live ? 'All WIT worlds' : 'All purposes' }, ...options.map(value => ({ value, label: value }))] })] : []),
    h('select', { key: 'filter-kind', label: live ? 'Access requests' : 'Compatibility', value: filters.kind,
      options: kind.map(([value, label]) => ({ value: value!, label: label! })) }),
    h('metric', { key: 'catalog-count-metric', label: 'Matches', text: count + ' shown' }));
  return column('browse', controls,
    ...(shown.length ? [column('component-list', ...shown.map(item => card(item, !!drafts?.has(item.key))))] : [column('no-results', text('empty-list', empty),
      ...(items.length ? [button('clear-filters', 'Clear filters')] : []))]),
    row('page-controls',
      ...(first > 0 ? [button('page-prev', 'Previous releases')] : []),
      ...(first + pageSize < filtered.length ? [button('page-next', 'Next releases')] : [])));
}
