/** Same keyed controls, independent bindings: machine, lab and article. */
import { h, type UiEvent, type UiNode, type Surface } from '@loop-kit/ui';
import { other, title, registration, specimen, type Recipe, type Plate } from './job';
export interface View {
  recipe: Recipe; plate: Plate; open: boolean; granted: boolean; last: string; count: number;
}
export type Action = 'print'|'swap'|'open'|'reject'|'grant'|'read'|'reset'|'align'|'key'|'spot'|'both'|'copy'|'export'|'clear'|'inspect';
const button = (key: Action, text: string, label = text) => h('button', { key, label, text });
const row = (key: string, ...items: UiNode[]) => h('row', { key }, ...items);
export function controls(state: View, part: 'panel'|'bench'|'inspector'|'figure'|'preview'): UiNode {
  const { recipe, plate, count } = state;
  const swap = button('swap', `Swap to ${title(other(recipe.screen)).toLowerCase()}`);
  const register = h('range', { key: 'register', label: 'Vermilion register', value: recipe.register, min: -6, max: 6, step: 1 });
  const adjustments = row('offset', h('text', {key:'ink-label',text:'Vermilion register'}), register, h('text', { key: 'shift', text: `${recipe.register > 0 ? '+' : ''}${recipe.register} px` }), button('align', 'Align'));
  const plates = row('plates', ...(['both','key','spot'] as const).map(p => button(p, (p === plate ? '✓ ' : '') + ({ both: 'Both inks', key: 'Petrol', spot: 'Vermilion' }[p]))));
  if (part === 'figure') return h('column', { key: 'plates-demo' }, adjustments, plates);
  if (part === 'preview') return row('tools', button('print','Print','Print proof'), button('swap','Swap screen',`Swap screen to ${title(other(recipe.screen)).toLowerCase()}`));
  if (part === 'bench') return row('tools', button('print', 'Print proof'), swap, button('open', state.open ? 'Close press' : 'Open the press'), ...(state.open ? [button('inspect','Inspect screen')] : []));
  if (part === 'inspector') return h('column', { key: 'inspector' },
    h('text', { key: 'attached', text: `${specimen} → ${title(recipe.screen)} · ${count} saved` }),
    row('experiments', button('reject','Try a v2 screen'), button('grant',state.granted ? 'Revoke access' : 'Grant wing detail'), button('read','Read detail')),
    h('text', { key: 'operation', text: state.last }));
  return h('column', { key: 'panel' }, adjustments, plates,
    row('outputs', button('copy','Copy recipe link'), button('export','Save PNG'), button('reset','Reset'), ...(count ? [button('clear','Clear drawer')] : [])));
}
/** Revisions and enabled controls are checked here as well as at the renderer boundary. */
export function bind(surface: Surface, dispatch: (action: Action | 'register', value?: number) => void) {
  let revision = -1, sequence = -1, disposed = false;
  const allowed = new Set<string>();
  function collect(node: UiNode) {
    if (node.disabled) return;
    if (node.type === 'button' || node.type === 'range') allowed.add(node.key);
    node.children?.forEach(collect);
  }
  function accept(event: UiEvent) {
    if (disposed || event.revision !== revision || event.sequence <= sequence || !allowed.has(event.key)) return;
    sequence = event.sequence;
    if (event.key === 'register') {
      if (event.type === 'change' && typeof event.value === 'number' && registration(event.value)) dispatch('register', event.value);
    } else if (event.type === 'activate') dispatch(event.key as Action);
  }
  const done = (async () => {
    while (!disposed) {
      const event = await surface.nextEvent();
      if (!event) break;
      accept(event);
    }
  })();
  return {
    render(root: UiNode) {
      if (disposed) return;
      allowed.clear(); collect(root);
      return surface.render({ revision: ++revision, root });
    },
    dispose() { disposed = true; surface.dispose(); return done; },
  };
}
