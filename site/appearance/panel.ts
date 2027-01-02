import { button, column, panel, row, text } from '../workbench/surface';
import { mountControl } from './control';
import { mountResin } from './resin';
import { openStore, type Item, type Slot } from './store';
import { applyAppearance } from './visual';

const slots: Slot[] = ['theme', 'gear'];
const labels = { theme: 'Theme', gear: 'Gears' };

/** One trusted host owns the dialog and both child panels. Items supply data only. */
export function mountAppearance(root: HTMLElement) {
  const desk = root.dataset.host === 'desk';
  const key = desk ? 'loop-desk-appearance-v1' : 'loop-site-appearance-v1';
  const controller = new AbortController();
  const { signal } = controller;
  const requested = new URL(location.href).searchParams.get('appearance');
  const dialog = document.createElement('dialog');
  dialog.className = 'appearance-dialog';
  dialog.setAttribute('aria-label', 'Marketplace appearance');
  dialog.innerHTML = `
    <header><div><small>Marketplace</small><h2>Appearance</h2></div>
      <button type="button" aria-label="Close appearance">Close</button></header>
    <div class="appearance-sample"><span data-loop-preview></span><strong></strong></div>
    <fieldset class="spring">
      <legend>Spring feel</legend>
      <label><input type="radio" name="spring" value="crisp"> Crisp</label>
      <label><input type="radio" name="spring" value="soft"> Soft</label>
      <label><input type="radio" name="spring" value="off"> Off</label>
      <p>Saved locally. Try the handle above.<span> System motion settings keep it still.</span></p>
    </fieldset>
    <div class="appearance-choices"></div>
    <div class="appearance-review">
      <p></p>
      <details><summary>Inspect pinned recipe</summary><code></code><div>SHA-256 checks the bundled settings. It cannot verify authorship.</div></details>
      <details class="appearance-fork"><summary>Fork a local copy</summary>
        <label>Copy name <input maxlength="48" autocomplete="off"></label>
      </details>
    </div>
    <div role="status"></div>
    <details class="appearance-history"><summary>Change history</summary><ol></ol></details>`;
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!;
  const launcher = document.createElement('button');
  launcher.type = 'button';
  launcher.className = 'appearance-launch';
  launcher.setAttribute('aria-haspopup', 'dialog');
  launcher.innerHTML = desk
    ? '<span data-loop-preview></span>Appearance'
    : '<span data-loop-preview></span><span>Customize appearance<small>Preview themes and gears</small></span><b aria-hidden="true">↗</b>';
  root.replaceChildren(launcher);
  document.body.append(dialog);
  const sample = find('.appearance-sample');
  const status = find('[role=status]');
  const name = find<HTMLInputElement>('.appearance-fork input');
  const host = desk ? 'desk' : 'site';
  const motion = [...dialog.querySelectorAll<HTMLInputElement>('.spring input')];
  const motionKey = 'loop-' + host + '-motion-v1';
  const rootStyle = document.documentElement.dataset;
  let saved = null;
  try { saved = localStorage.getItem(motionKey); } catch { /* Session only. */ }
  rootStyle.loopMotion = saved === 'soft' || saved === 'off' ? saved : 'crisp';
  for (const option of motion) {
    option.checked = rootStyle.loopMotion === option.value;
    option.onchange = () => {
      rootStyle.loopMotion = option.value;
      try {
        if (option.value === 'crisp') localStorage.removeItem(motionKey);
        else localStorage.setItem(motionKey, option.value);
      } catch { find('.spring p').textContent = 'Motion changed for this visit only.'; }
    };
  }
  mountResin(signal);
  const angle = mountControl(sample, signal, {
    host, scope: 'gear-angle', label: 'Gear angle', unit: '°', min: 0, max: 360, value: 180,
    show(value) {
      sample.querySelectorAll('.loop-wheel').forEach((wheel, i) => {
        wheel.setAttribute('transform', i ? `translate(207 75) rotate(${10 - value})` : `translate(75 75) rotate(${value})`);
      });
    },
  });
  const children = slots.map(slot => {
    const child = panel(document, signal, ({ key }) => void act(slot, key));
    child.root.setAttribute('role', 'group');
    child.root.setAttribute('aria-label', labels[slot]);
    find('.appearance-choices').append(child.root);
    return child;
  });
  const actions = panel(document, signal, ({ key }) => void act(selected?.slot, key));
  const fork = panel(document, signal, () => void act(selected?.slot, 'fork'));
  find('.appearance-review').append(actions.root);
  find('.appearance-fork').append(fork.root);
  let store: Awaited<ReturnType<typeof openStore>> | undefined;
  let selected: Item | undefined;
  let busy = false;
  let generation = 0;
  function paint() {
    applyAppearance(document.documentElement, store?.active.theme?.variant ?? null, store?.active.gear?.variant ?? null);
  }
  function titleFor(item: Item) {
    return item.source && item.name.toLowerCase() === 'resin' ? item.name + ' (fork)' : item.name;
  }
  function render(message = '') {
    if (!store || signal.aborted) return;
    const { items, active, error, log, canRevert } = store;
    const blocked = busy || !!error;
    paint();
    const choice = selected;
    const preview = (slot: Slot) => choice?.slot === slot ? choice : active[slot];
    applyAppearance(sample, preview('theme')?.variant ?? null, preview('gear')?.variant ?? null);
    angle.refresh();
    find('.spring').hidden = preview('theme')?.variant !== 'resin' && active.theme?.variant !== 'resin';
    find('.appearance-sample strong').textContent = choice ? `Preview · ${titleFor(choice)}` : 'Installed appearance';
    children.forEach((child, i) => {
      const slot = slots[i]!;
      const group = items.filter(item => item.slot === slot);
      child.commit(column(slot,
        text('label', labels[slot]),
        row('options', ...group.map(item => button('pick-' + item.id, titleFor(item), undefined, busy))),
        text('current', 'Installed · ' + (active[slot] ? titleFor(active[slot]) : 'Original')),
        button('revert', 'Revert ' + slot, 'Revert ' + slot, blocked || !canRevert(slot))));
      for (const item of group) {
        const option = child.find('pick-' + item.id)!;
        option.setAttribute('aria-pressed', String(choice?.id === item.id));
        option.dataset.variant = item.variant;
      }
    });
    const parent = items.find(item => item.id === choice?.source);
    find('.appearance-review p').textContent = choice
      ? `${parent ? 'Fork of ' + parent.name + '. ' : ''}Install changes only the ${choice.slot} in this browser for this ${desk ? 'desk' : 'site'}. Fork saves a named copy. Both write local history. No code, downloads or account access.`
      : items.length ? 'Choose a theme or gear to preview.' : 'No verified items are available.';
    find('.appearance-review details').hidden = !choice;
    find('.appearance-fork').hidden = !choice;
    find('code').textContent = choice ? `${choice.slot} / ${choice.variant} · ${choice.id}\n${choice.digest}` : '';
    const installed = choice && active[choice.slot]?.id === choice.id;
    actions.commit(row('actions', store.canReset
      ? button('reset', 'Reset damaged history', 'Reset damaged history', busy)
      : button('install', installed ? 'Installed' : 'Install ' + (choice?.name ?? ''), undefined, blocked || !choice || installed)));
    actions.root.hidden = !choice && !store.canReset;
    fork.commit(button('fork', 'Save fork', undefined, blocked || !choice));
    name.disabled = blocked;
    status.textContent = error || message || '';
    const title = (id: string | null) => {
      const item = items.find(item => item.id === id);
      return item ? titleFor(item) : id ?? 'Original';
    };
    find('ol').replaceChildren(...log.slice(-50).reverse().map(entry => {
      const line = document.createElement('li');
      line.textContent = `${entry.action} · ${entry.slot} · ${title(entry.from)} → ${title(entry.to)} · ${new Date(entry.at).toLocaleString()}`;
      return line;
    }));
    find('.appearance-history summary').textContent = `Change history (${log.length > 50 ? 'latest 50 of ' : ''}${log.length})`;
  }
  async function act(slot: Slot | undefined, command: string) {
    if (busy || !store || !dialog.open || signal.aborted) return;
    if (command.startsWith('pick-')) {
      selected = store.items.find(item => item.slot === slot && command === 'pick-' + item.id);
      name.value = '';
      render('Preview only. Close to keep the installed appearance.');
      return;
    }
    const choice = selected;
    busy = true;
    dialog.setAttribute('aria-busy', 'true');
    try {
      let message = '';
      if (command === 'reset') {
        if (!window.confirm('Erase damaged local appearance history and forks, then restore both originals?')) return;
        await store.reset();
        selected = store.items[0];
        message = 'Original appearance restored.';
      } else if (command === 'revert' && slot) {
        await store.revert(slot);
        selected = store.active[slot] ?? undefined;
        message = labels[slot] + ' restored.';
      } else if (choice && command === 'install') {
        await store.install(choice.id);
        message = choice.name + ' installed.';
      } else if (choice && command === 'fork') {
        selected = await store.fork(choice.id, name.value);
        name.value = '';
        find<HTMLDetailsElement>('.appearance-fork').open = false;
        message = 'Saved ' + selected.name + '. Preview only.';
      }
      busy = false;
      render(message);
      if (dialog.open && (document.activeElement === document.body || command === 'fork')) {
        const install = actions.find('install');
        (install?.matches(':enabled') ? install : find('header button')).focus();
      }
    } catch (error) {
      busy = false;
      render(error instanceof Error ? error.message : 'Change denied.');
    } finally {
      busy = false;
      dialog.removeAttribute('aria-busy');
    }
  }
  async function load(initial = false) {
    const token = ++generation;
    let storage: Storage | null = null;
    try { storage = localStorage; } catch { /* Preview still works. */ }
    const next = await openStore(storage, key, signal);
    if (signal.aborted || token !== generation) return;
    store = next;
    const linked = initial && requested ? next.items.find(item => item.id === requested) : undefined;
    selected = linked || next.active.theme || next.items[0];
    render(initial && requested && !linked ? 'Unknown appearance. No changes made.' : '');
    if (initial && requested && !dialog.open) dialog.showModal();
  }
  launcher.addEventListener('click', () => dialog.showModal(), { signal });
  find('header button').addEventListener('click', () => dialog.close(), { signal });
  dialog.addEventListener('close', () => {
    name.value = '';
    angle.cancel();
    if (requested) {
      const url = new URL(location.href);
      url.searchParams.delete('appearance');
      history.replaceState(history.state, '', url);
    }
    launcher.focus();
    if (!busy) {
      store = undefined;
      void load();
    }
  }, { signal });
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) {
      if (dialog.open) status.textContent = 'Appearance changed in another tab. Close and reopen to refresh.';
      else if (!busy) void load();
    }
  }, { signal });
  void load(true);
  return () => {
    controller.abort();
    dialog.close();
    dialog.remove();
    launcher.remove();
  };
}
