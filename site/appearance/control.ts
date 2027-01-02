import { defaults, limits, openProfile, type Settings } from './profile.js';
import { mountScrub } from './scrub.js';

interface Control {
  host: 'site' | 'desk';
  scope: string;
  label: string;
  unit: string;
  min: number;
  max: number;
  value: number;
  show(value: number): void;
}

/** The practice slider shares the input rules but has no path to the live callback. */
export function mountControl(parent: HTMLElement, signal: AbortSignal, control: Control) {
  const { host, scope, label, unit } = control;
  const profile = openProfile(host, scope);
  const section = document.createElement('div');
  section.className = 'scrub-control';
  section.innerHTML = `<div><b></b><span></span></div><div class="scrub-rail"></div>
    <button type="button">Configure interaction here</button>`;
  parent.append(section);
  const readout = section.querySelector('span')!;
  section.querySelector('b')!.textContent = label;
  const configure = section.querySelector('button')!;
  let value = control.value;
  function display(n: number) {
    readout.textContent = n + unit;
    control.show(n);
  }
  const live = mountScrub(section.querySelector<HTMLElement>('.scrub-rail')!, {
    ...control, signal, settings: () => profile.current, preview: display,
    commit(n) { value = n; display(n); },
  });
  display(value);

  configure.addEventListener('click', () => {
    const dialog = document.createElement('dialog');
    const owner = new AbortController();
    dialog.className = 'interaction-dialog';
    dialog.setAttribute('aria-label', 'Configure ' + label);
    dialog.innerHTML = `<header><div><small>Personal controls</small><h2></h2></div><button>Close</button></header>
      <p class="winner"></p>
      <div class="practice"><div><b>Practice copy</b><span></span></div><div class="scrub-rail"></div></div>
      <div class="parameters"></div>
      <p>Drag the handle past the threshold or tap the track. Use arrow keys to step. Hold Shift for single units.</p>
      <p class="baseline"></p>
      <footer><button>Apply locally</button><button>Undo</button><button>Reset</button></footer>
      <p role="status"></p>`;
    const find = (selector: string) => dialog.querySelector<HTMLElement>(selector)!;
    const [close, apply, undo, reset] = [...dialog.querySelectorAll('button')] as
      [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement, HTMLButtonElement];
    const output = find('.practice span');
    const status = find('[role=status]');
    find('h2').textContent = label;
    find('.baseline').textContent = `Reset clears this control’s history on this ${host} and restores ${defaults.thresholdPx}px threshold, ${defaults.grabPx}px hit width and ${defaults.step}${unit} steps.`;
    let draft = profile.current;
    const write = (n: number) => { output.textContent = n + unit; };
    const practice = mountScrub(find('.scrub-rail'), {
      signal: owner.signal, scope, label: 'Practice ' + label, min: control.min, max: control.max, value,
      settings: () => draft, preview: write, commit: write,
    });
    write(value);
    const fields = [
      ['thresholdPx', 'Drag threshold', 'px'], ['grabPx', 'Hit width', 'px'], ['step', 'Snap step', unit],
    ] as const;
    const inputs = fields.map(([key, title, suffix]) => {
      const field = document.createElement('label');
      field.textContent = title;
      const input = document.createElement('input');
      const [min, max] = limits[key];
      Object.assign(input, { type: 'number', min, max, required: true, inputMode: 'numeric' });
      input.setAttribute('aria-label', title);
      field.append(input, min + '–' + max + ' ' + suffix);
      find('.parameters').append(field);
      input.oninput = () => {
        const invalid = inputs.some(({ input }) => !input.validity.valid);
        apply.disabled = invalid || !!profile.error;
        status.textContent = invalid ? 'Enter whole numbers in the ranges shown.' : 'Practice only. Apply to save in this browser.';
        if (!invalid) {
          draft = Object.fromEntries(inputs.map(({ key, input }) => [key, input.valueAsNumber])) as Settings;
          practice.refresh();
        }
      };
      return { key, input };
    });
    function sync(message: string) {
      draft = profile.current;
      for (const { key, input } of inputs) input.valueAsNumber = draft[key];
      practice.refresh();
      live.refresh();
      find('.winner').textContent = 'Live · ' + profile.explanation;
      undo.disabled = !profile.canUndo;
      apply.disabled = !!profile.error;
      status.textContent = profile.error ?? message;
    }
    function change(save: () => void, message: string) {
      try { save(); sync(message); }
      catch (error) { status.textContent = error instanceof Error ? error.message : 'Could not save.'; }
    }
    close.onclick = () => dialog.close();
    apply.onclick = () => change(() => profile.apply(draft), 'Applied in this browser.');
    undo.onclick = () => change(profile.undo, 'Previous rule restored.');
    reset.onclick = () => change(profile.reset, 'Defaults restored.');
    function dispose() {
      owner.abort();
      dialog.remove();
      signal.removeEventListener('abort', dispose);
    }
    signal.addEventListener('abort', dispose, { once: true });
    dialog.onclose = dispose;
    sync('Practice leaves the live control unchanged.');
    document.body.append(dialog);
    dialog.showModal();
  }, { signal });
  return { refresh: () => display(value), cancel: live.cancel };
}
