import { createManager, type View } from '../examples/host-kits/provider-manager/manager';
import { recover, type Store } from '../examples/host-kits/provider-manager/recovery';
import { mountManager } from '../examples/host-kits/provider-manager/surface';
import { specimen } from './press/job';

// The entire editable project is one closed recipe. Display every field of the pin.
const pin = (binding: string, step: number) => `${specimen} / ${binding} / ${step}px`;
const store: Store = {
  getItem: key => sessionStorage.getItem('loop.site.' + key),
  setItem: (key, value) => sessionStorage.setItem('loop.site.' + key, value),
};

export function startWorkspace(root: HTMLElement) {
  const find = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const expand = root.querySelector<HTMLButtonElement>('[data-expand]')!;
  const undo = root.querySelector<HTMLButtonElement>('[data-undo]')!;
  const inspect = find('[data-inspect]');
  const reset = find('[data-reset]');
  const status = find('[role=status]');
  const panel = find('[data-manager]');
  const open = () => createManager(store, summary => window.confirm(summary));
  let manager = open();
  let height = 100;
  const history: number[] = [];

  function draw(view: View) {
    const editor = view.binding && view.pixels ? pin(view.binding, view.pixels) : null;
    const step = manager.step();
    const preview = step ? pin(view.active, step) : null;
    const ready = !!preview && editor === preview;
    panel.dataset.phase = view.phase;
    const progress = height === 100
      ? `In Preview, choose Expand +${step} px. The shutter will open to ${100 + step} px.`
      : `Shutter open to ${height} px. Revoke stops expansion. Undo expansion rolls back one step.`;
    find('[data-guide]').textContent = {
      missing: 'Choose Acquire to load the bundled provider.',
      installed: 'Choose 20 px to reveal more on each click, or 10 px for finer control.',
      configured: 'Bind connects your chosen step to this preview.',
      bound: 'Review the requirements, then Authorize for this session. You can cancel.',
      authorized: 'Choose Activate to use the new step.',
      active: ready ? progress : 'The editor and preview differ. Reset to start again.',
      revoked: 'Expansion is off. Restore asks for permission again.',
      broken: 'Allow tab storage and reset the workspace to start again.',
    }[view.phase];
    find('[data-editor]').textContent = editor ?? (view.pixels ? `Draft · ${view.pixels} px` : 'Unbound');
    find('[data-preview-pin]').textContent = preview ?? 'Waiting for activation';
    find('[data-shutter]').style.height = height + 'px';
    find('[data-size]').textContent = height + ' px';
    expand.disabled = !ready || height >= 240;
    expand.textContent = ready ? `Expand +${step} px` : 'Expand';
    undo.disabled = !history.length;
    reset.hidden = view.phase === 'missing';
    status.textContent = view.message || (ready
      ? height >= 240 ? 'Fully open. Undo a step or reset the workspace.' : 'Pins match. Expand to reveal more of the print.'
      : preview ? 'Pins differ. Reset the workspace.' : 'Activate the provider to enable Expand.');
    return ready ? step : 0;
  }

  function mount() {
    const initial = manager.inspect();
    draw(initial);
    return mountManager(panel, initial, (action, revision) => {
      const next = manager.run({ action, revision });
      draw(next);
      if (action === 'activate' && !expand.disabled) {
        expand.focus({ preventScroll: true });
        expand.scrollIntoView({ block: 'center' });
      }
      return next;
    });
  }
  let dispose = mount();
  // Host controls can discover storage invalidation outside the manager's event loop.
  function refresh() {
    const view = manager.inspect();
    if (view.phase === 'broken') {
      dispose();
      dispose = mount();
      return 0;
    }
    return draw(view);
  }
  inspect.hidden = false;
  inspect.onclick = () => {
    refresh();
    inspect.setAttribute('aria-expanded', String(inspect.getAttribute('aria-expanded') !== 'true'));
  };
  expand.onclick = () => {
    const step = refresh();
    if (!step || height >= 240) return;
    history.push(height);
    height += step;
    draw(manager.inspect());
  };
  undo.onclick = () => {
    height = history.pop() ?? height;
    refresh();
  };
  reset.onclick = event => {
    if (!event.isTrusted || !confirm('Clear this shutter’s binding, permission and history, and return to 100 px?')) return;
    try { recover(store); }
    catch { status.textContent = 'Reset failed. Allow tab storage and reload.'; return; }
    dispose();
    height = 100;
    history.length = 0;
    manager = open();
    dispose = mount();
    panel.querySelector('button')?.focus();
  };
  window.addEventListener('pagehide', event => {
    dispose();
    expand.disabled = true;
    expand.onclick = undo.onclick = inspect.onclick = reset.onclick = null;
    if (event.persisted) window.addEventListener('pageshow', () => startWorkspace(root), { once: true });
  }, { once: true });
}
