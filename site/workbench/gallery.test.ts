import { expect, test } from 'bun:test';
import { RecordingSurface, type UiNode } from '@loop-kit/ui';
import { STATIC_CATALOG } from './catalog';
import { cleared, examples, gallery, local, matches } from './gallery';
import { exampleQuery, exhibit } from './detail';
import { parseRecipe } from '../press/job';
import { marketplaceMarkup } from './template';

function flatten(node: UiNode): string[] {
  return [node.key, ...(node.children?.flatMap(flatten) ?? [])];
}

test('every built-in sketch identifies its real UTF-8 source, not a registry artifact', () => {
  for (const c of STATIC_CATALOG) {
    expect(new Bun.CryptoHasher('sha256').update(c.source).digest('hex')).toBe(c.sha256);
  }
  expect(local.filter(item => matches(item, { ...cleared, query: 'Engraving moth' })).map(item => item.key)).toEqual(['press']);
  expect(local.filter(item => matches(item, { ...cleared, kind: 'Sketch', purpose: 'Data' }))).toHaveLength(2);
  expect(local.filter(item => matches(item, { ...cleared, query: 'loop:document-tool/documents' }))).toHaveLength(1);
});

test('the gallery records a real Loop search, selection and screen change without a DOM', async () => {
  const surface = new RecordingSurface();
  const recipe = parseRecipe(new URLSearchParams('screen=halftone&register=-2&token=ignored'));
  try {
    surface.render({ revision: 0, root: gallery(local, cleared, 0, false) });
    surface.event({ revision: 0, sequence: 1, type: 'change', key: 'search-input', value: 'moth' });
    const query = String((await surface.nextEvent())?.value);
    surface.render({ revision: 1, root: gallery(local, { ...cleared, query }, 0, false) });
    expect(flatten(surface.frame!.root).filter(key => key.startsWith('open:'))).toEqual(['open:press']);
    surface.event({ revision: 1, sequence: 2, type: 'activate', key: 'open:press' });
    const action = await surface.nextEvent();
    const example = examples.find(item => `open:${item.id}` === action?.key)!;
    surface.render({ revision: 2, root: exhibit(example, recipe) });
    surface.event({ revision: 2, sequence: 3, type: 'activate', key: 'plate:engraving' });
    expect((await surface.nextEvent())?.key).toBe('plate:engraving');
    expect(exampleQuery(example, { ...recipe, screen: 'engraving' })).toBe('example=press&screen=engraving&register=-2');
    expect(JSON.stringify(surface.frame)).not.toContain('ignored');
  } finally { surface.dispose(); }
});

test('static reading path contains working local links before hydration', () => {
  const html = marketplaceMarkup('../');
  for (const { id } of examples) expect(html).toContain(`../playground/?example=${id}`);
  expect(html).not.toContain('password');
});
