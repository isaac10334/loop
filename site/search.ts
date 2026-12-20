/** Native browser search box, dialog and links. Loop controls the local scope of the query. */
import { createDomSurface } from '@loop-kit/host-browser';
import { h, type Surface } from '@loop-kit/ui';

const groups = ['All','Docs','Playground','Marketplace','Blog'] as const;
export type Filter = typeof groups[number];
export type SearchEntry = { title: string; group: string; href: string; text: string };
function category(group: string): Filter {
  if (group === 'Explore') return 'Marketplace';
  if (group === 'Blog' || group === 'Playground') return group;
  return 'Docs';
}
export function matches(entries: readonly SearchEntry[], query: string, filter: Filter) {
  const words = query.trim().toLowerCase().slice(0,160).split(/\s+/).filter(Boolean);
  return entries.filter(entry => filter === 'All' || category(entry.group) === filter)
    .map(entry => ({ entry, score: words.reduce((score, word) => score + (entry.title.toLowerCase().includes(word) ? 5 : entry.text.includes(word) ? 1 : -100), 0) }))
    .filter(item => item.score >= 0).sort((a,b)=>b.score-a.score).slice(0,10).map(item=>item.entry);
}
export function bindSearch(surface: Surface, select: (value: Filter)=>void) {
  let revision = 0, sequence = -1, selected: Filter = 'All', disposed = false;
  function paint() {
    surface.render({ revision, root: h('row',{key:'scope'},...groups.map(text =>
      h('button',{key:`find-${text}`,label:`${text}${text === selected ? ', selected' : ''}`,text:text === selected ? `✓ ${text}` : text}))) });
  }
  paint();
  const done = (async () => {
    while (!disposed) {
      const event = await surface.nextEvent();
      if (!event || disposed) return;
      if (event.type !== 'activate' || event.revision !== revision || event.sequence <= sequence) continue;
      const group = groups.find(name => event.key === `find-${name}`);
      if (!group) continue;
      sequence = event.sequence;
      selected = group; revision++;
      paint(); select(selected);
    }
  })();
  return () => { disposed = true; surface.dispose(); return done; };
}
export function attachSearch(root: HTMLElement, select: (value: Filter)=>void) {
  return bindSearch(createDomSurface({ root }), select);
}
