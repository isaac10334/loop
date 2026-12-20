import { createInspectorModel, type Tool } from './interaction.js';

/** Mount local controls; caller owns all pointer routing, authorization and world updates. */
export function install(root: HTMLElement, world: string, signal: AbortSignal) {
  let storage: Storage | undefined;
  try {
    storage = root.ownerDocument.defaultView?.sessionStorage;
  } catch {
    /* Optional storage. */
  }
  const model = createInspectorModel(world, storage);
  const panel = root.ownerDocument.createElement('details');
  panel.className = 'spillway-interaction';
  panel.innerHTML = `<summary>Interaction controls</summary>
    <p>Local to this tab and world. Release on a tile with the same rule. Changes never grant permission.</p>
    <p data-focus></p><div class="si-controls">
    <label>Scope <select data-scope><option value="tile">Selected tile</option><option value="world">All tiles</option></select></label>
    <label>Drag <select data-action><option value="inherit">Inherit broader rule</option><option value="dig">Dig</option><option value="fill">Fill</option><option value="disabled">Disabled</option></select></label>
    <label>Threshold (px) <input data-threshold type="number" min="1" max="24" step="1" value="3"></label></div>
    <p>Current: <output data-before></output><br>Proposed: <output data-after></output><br>Other tile: <output data-other></output></p>
    <div class="si-buttons"><button type="button" data-patch>Apply</button><button type="button" data-restore>Restore rule</button><button type="button" data-undo>Undo</button><button type="button" data-reset>Reset</button></div>
    <p data-notice role="status"></p>`;
  root.append(panel);
  const get = <T extends HTMLElement>(name: string) => panel.querySelector<T>(`[data-${name}]`)!;
  const scope = get<HTMLSelectElement>('scope'),
    action = get<HTMLSelectElement>('action'),
    threshold = get<HTMLInputElement>('threshold');
  const settings = () => ({
    scope: scope.value as 'tile' | 'world',
    action: action.value as Tool | 'disabled' | 'inherit',
    threshold: Number(threshold.value),
  });
  function render() {
    const state = model.state(),
      options = settings(),
      other = (state.selected + 1) % 64;
    get('focus').textContent = `Tile ${state.selected} · active tool ${state.tool}`;
    get('before').textContent = model.describe();
    get('after').textContent = model.preview(options.scope, options.action, options.threshold);
    get('other').textContent =
      `Tile ${other}: ${model.preview(options.scope, options.action, options.threshold, other)}`;
    get('notice').textContent = state.notice;
    get<HTMLButtonElement>('patch').disabled = !threshold.checkValidity();
    get<HTMLButtonElement>('undo').disabled = !state.canUndo;
  }
  panel.addEventListener('input', render, { signal });
  get('patch').addEventListener(
    'click',
    () => {
      if (threshold.checkValidity()) {
        const s = settings();
        model.patch(s.scope, s.action, s.threshold);
        render();
      }
    },
    { signal },
  );
  get('restore').addEventListener(
    'click',
    () => {
      model.restore(settings().scope);
      render();
    },
    { signal },
  );
  get('undo').addEventListener(
    'click',
    () => {
      model.undo();
      render();
    },
    { signal },
  );
  get('reset').addEventListener(
    'click',
    () => {
      model.reset();
      render();
    },
    { signal },
  );
  const dispose = () => {
    model.cancel();
    panel.remove();
  };
  if (signal.aborted) dispose();
  else signal.addEventListener('abort', dispose, { once: true });
  render();
  return {
    select(slot: number, tool: Tool) {
      if (signal.aborted) return;
      model.sync();
      model.select(slot, tool);
      render();
    },
    begin(slot: number, tool: Tool, x: number, y: number, revision: number) {
      if (signal.aborted) return;
      model.begin(slot, tool, x, y, revision);
      render();
    },
    end(slot: number, x: number, y: number, revision: number): Tool | undefined {
      if (signal.aborted) return;
      const result = model.end(slot, x, y, revision);
      render();
      return result;
    },
    cancel() {
      model.cancel();
    },
  };
}
