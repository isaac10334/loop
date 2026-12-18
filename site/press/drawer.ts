/** Tab-local replay log. Store only the closed recipe vocabulary. Never restore handles or consent. */
import { parseRecipe, recipeQuery, type Recipe, type Plate } from './job';

export function readDrawer(value: string | null, recipe: Recipe) {
  const empty = { plate: 'both' as Plate, sheets: [] as Recipe[] };
  if (!value || value.length > 360) return empty;
  const [key, view, ...sheets] = value.split('|');
  if (sheets.length > 4 || (view !== 'both' && view !== 'key' && view !== 'spot')) return empty;
  const clean = sheets.map(s => parseRecipe(new URLSearchParams(s)));
  if (clean.some((entry,i) => recipeQuery(entry) !== sheets[i])) return empty;
  return { plate: key === recipeQuery(recipe) ? view as Plate : 'both' as Plate, sheets:clean };
}

export function tabDrawer(prefix: string) {
  const key = `loop:nocturne:1:${new URL(prefix,location.href).pathname}`;
  return {
    load(recipe: Recipe) {
      try { return readDrawer(sessionStorage.getItem(key),recipe); }
      catch { return readDrawer(null,recipe); }
    },
    save(recipe: Recipe, plate: Plate, sheets: readonly Recipe[]) {
      try {
        sessionStorage.setItem(key,[recipeQuery(recipe),plate,...sheets.slice(0,4).map(recipeQuery)].join('|'));
        return true;
      } catch { return false; }
    },
  };
}
