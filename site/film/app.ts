import { createDomSurface } from '@loop-kit/host-browser';
import { h, type UiEvent } from '@loop-kit/ui';
import { frames } from './markup';

/** A stable key keeps the native slider (and its focus) across commits. */
export function controls(tick: number, revision: number) {
  return {
    revision,
    root: h('column', { key: 'film' },
      h('range', { key: 'tick', label: 'Recorded tick', min: 1, max: frames.length, step: 1, value: tick }),
      h('row', { key: 'stops' }, ...frames.map(({ key }, i) =>
        h('button', { key, text: key, label: `${key} · Show tick ${i + 1}` }))),
    ),
  };
}

export function selectedTick(event: UiEvent) {
  if (event.type === 'change' && event.key === 'tick' && typeof event.value === 'number') return event.value;
  if (event.type === 'activate') return frames.findIndex(f => f.key === event.key) + 1;
  return 0;
}

/** Host-owned images and evidence stay readable when the surface is absent or disposed. */
export function mountFilm(root: HTMLElement): () => void {
  const slot = root.querySelector<HTMLElement>('.film-slider')!;
  const stills = root.querySelectorAll<HTMLElement>('[data-film-still]');
  const proofs = root.querySelectorAll<HTMLElement>('[data-film-proof]');
  const surface = createDomSurface({ root: slot });
  let revision = 0;
  let closed = false;
  void surface.render(controls(1, revision));
  const slider = slot.querySelector('input')!;
  const buttons = slot.querySelectorAll('button');
  function show(tick: number) {
    if (!frames[tick - 1]) return;
    stills.forEach((still, i) => {
      still.hidden = i + 1 !== tick;
      proofs[i]!.hidden = still.hidden && !closed;
      buttons[i]!.setAttribute('aria-pressed', String(!still.hidden));
    });
  }
  // Loop commits a range on change. Preview its still during a drag without publishing an extra event.
  const preview = () => show(slider.valueAsNumber);
  slider.addEventListener('input', preview);
  show(1);
  void (async () => {
    while (!closed) {
      const event = await surface.nextEvent();
      if (!event || closed) return;
      const tick = selectedTick(event);
      if (event.revision !== revision || !frames[tick - 1]) continue;
      void surface.render(controls(tick, ++revision));
      show(tick);
    }
  })();
  return () => {
    if (closed) return;
    closed = true;
    slider.removeEventListener('input', preview);
    show(1);
    surface.dispose();
  };
}
