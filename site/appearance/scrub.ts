import { beginInteraction, type InteractionCancelReason } from '@loop-kit/ui';
import { limits, resolveScrub, type Settings } from './profile.js';

type ScrubOptions = {
  signal: AbortSignal;
  scope: string;
  label: string;
  min: number;
  max: number;
  value: number;
  settings: () => Settings;
  preview?: (value: number) => void;
  commit: (value: number) => void;
};

/** A relative drag adjusts the captured value. A tap on the track seeks directly.
 * Hosts call set on external changes and cancel before hiding the control. */
export function mountScrub(rail: HTMLElement, options: ScrubOptions) {
  const { signal, label, scope, min, max } = options;
  const thumb = document.createElement('span');
  thumb.dataset.thumb = '';
  rail.replaceChildren(thumb);
  rail.dataset.scrub = '';
  rail.tabIndex = 0;
  rail.setAttribute('role', 'slider');
  rail.setAttribute('aria-label', label);
  rail.setAttribute('aria-valuemin', String(min));
  rail.setAttribute('aria-valuemax', String(max));
  // Reserve the widest possible hit area even at either end of the track.
  const gutter = limits.grabPx[1] / 2;
  const clamp = (n: number) => Math.min(max, Math.max(min, Math.round(n)));
  let value = clamp(options.value);
  let rule = resolveScrub(scope, options.settings());
  let active: { id: number; cancel: (reason: InteractionCancelReason) => void } | undefined;

  function paint(n: number) {
    const fraction = (n - min) / (max - min);
    rail.style.setProperty('--scrub-position', `calc(${fraction * 100}% + ${gutter * (1 - 2 * fraction)}px)`);
    rail.setAttribute('aria-valuenow', String(n));
    const width = rule.winner.behavior.grabPx!;
    thumb.style.width = `${width}px`;
    thumb.style.left = `calc(var(--scrub-position) - ${width / 2}px)`;
  }
  function accept(next: number) {
    const changed = next !== value;
    value = next;
    paint(value);
    if (changed) options.commit(value);
    else options.preview?.(value);
  }
  function cancel(reason: InteractionCancelReason = 'cancel') {
    active?.cancel(reason);
  }
  function press(event: PointerEvent) {
    if (active || !event.isPrimary || event.button !== 0) return;
    const { pointerId: id, clientX: x, clientY: y } = event;
    const bounds = rail.getBoundingClientRect();
    const span = bounds.width - gutter * 2;
    if (span <= 0) return;
    rail.focus({ preventScroll: true });
    rail.setPointerCapture(id);
    const point = (e: PointerEvent) => ({
      pointerId: e.pointerId, generation: 0, head: value, x: e.clientX, y: e.clientY,
      logical: min + (e.clientX - bounds.left - gutter) * (max - min) / span,
      modifiers: e.shiftKey ? ['Shift'] : [],
    });
    const gesture = thumb.contains(event.target as Node)
      ? beginInteraction(rule, { ...point(event), value }) : null;
    const capture = new AbortController();
    function finish() {
      active = undefined;
      capture.abort();
      delete rail.dataset.dragging;
      if (rail.hasPointerCapture(id)) rail.releasePointerCapture(id);
    }
    active = { id, cancel(reason) {
      gesture?.cancel(reason);
      finish();
      paint(value);
      options.preview?.(value);
    } };
    function sample(e: PointerEvent) {
      if (e.pointerId !== id) return;
      if (!rail.isConnected) return cancel('removed');
      const released = e.type === 'pointerup';
      if (!gesture) {
        if (Math.hypot(e.clientX - x, e.clientY - y) > 5) return cancel();
        if (released) {
          const step = e.shiftKey ? 1 : rule.winner.behavior.step!;
          finish();
          accept(clamp(value + Math.round((point(e).logical - value) / step) * step));
        }
        return;
      }
      const result = gesture.sample({ ...point(e), phase: released ? 'release' : 'move' });
      if (result.phase === 'preview') {
        rail.dataset.dragging = '';
        paint(clamp(result.value));
        options.preview?.(clamp(result.value));
      } else if (result.phase === 'propose') {
        finish();
        accept(clamp(result.value));
      } else if (released || result.phase === 'cancelled') cancel();
    }
    rail.addEventListener('pointermove', sample, { signal: capture.signal });
    rail.addEventListener('pointerup', sample, { signal: capture.signal });
  }
  rail.addEventListener('pointerdown', press, { signal });
  rail.addEventListener('pointercancel', e => { if (e.pointerId === active?.id) cancel(); }, { signal });
  rail.addEventListener('lostpointercapture', e => {
    if (e.pointerId === active?.id) cancel('lost-capture');
  }, { signal });
  rail.addEventListener('blur', () => cancel('blur'), { signal });
  window.addEventListener('blur', () => cancel('blur'), { signal });
  document.addEventListener('visibilitychange', () => { if (document.hidden) cancel('blur'); }, { signal });
  signal.addEventListener('abort', () => cancel('removed'), { once: true });
  rail.addEventListener('keydown', e => {
    if (e.key === 'Escape' && active) {
      e.preventDefault();
      e.stopPropagation();
      cancel('escape');
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
    const step = e.shiftKey ? 1 : rule.winner.behavior.step!;
    const targets: Record<string, number> = {
      ArrowLeft: value - step, ArrowDown: value - step, ArrowRight: value + step, ArrowUp: value + step,
      PageDown: value - 10 * step, PageUp: value + 10 * step, Home: min, End: max,
    };
    if (!Object.hasOwn(targets, e.key)) return;
    e.preventDefault();
    if (!active) accept(clamp(targets[e.key]!));
  }, { signal });
  paint(value);
  return {
    cancel,
    refresh() {
      cancel('replaced');
      rule = resolveScrub(scope, options.settings());
      paint(value);
    },
    set(next: number) {
      cancel('replaced');
      value = clamp(next);
      paint(value);
    },
  };
}
