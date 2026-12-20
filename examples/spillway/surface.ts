import type { MaterialMode } from './material-cache.js';

/** The component digest is a label for the operator. The renderer never
 * executes imported code, and all three outputs must fit a reviewed mapping. */
export function surfacePolicy(input: unknown) {
  const value = input as { version: number; type: string; rules: number; component: string; table: number[] };
  if (
    !value ||
    Object.keys(value).length !== 5 ||
    value.version !== 1 ||
    value.type !== 'surface' ||
    (value.rules !== 1 && value.rules !== 2) ||
    typeof value.component !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.component) ||
    !Array.isArray(value.table) ||
    value.table.length !== 3
  )
    throw Error('Invalid surface policy');
  const names: MaterialMode[] = ['natural', 'survey', 'clay'];
  const modes = names.map((_, i) => {
    const slot = value.table[i];
    if (slot !== (i + value.rules) % 3) throw Error('Unsupported surface mapping');
    return names[slot]!;
  });
  return { modes, label: value.component.slice(0, 12) };
}
