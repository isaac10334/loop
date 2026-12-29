/** Local provider selection. Only the check can be pending. Switching is synchronous. */
import { h, type UiEvent } from '@loop-kit/ui';
import { createDomSurface } from '@loop-kit/host-browser';

export type Provider = 'standard' | 'double';
export type Check = (candidate: Provider, signal: AbortSignal) => Promise<boolean>;
type Phase = 'idle' | 'review' | 'pending' | 'denied' | 'failed';
const button = (key: string, label: string, disabled = false) =>
  h('button', { key, label, text: label, disabled });

export function mountReview(root: HTMLElement, check: Check, activate: (value: Provider) => void,
  record: (event: UiEvent) => void, presented: () => void) {
  const surface = createDomSurface({ root });
  let revision = -1, active: Provider = 'standard', phase: Phase = 'idle';
  let pending: AbortController | undefined;
  const candidate = () => active === 'standard' ? 'double' : 'standard';

  function render(next: Phase) {
    phase = next;
    const idle = phase === 'idle', busy = phase === 'pending';
    const key = idle ? 'review' : phase === 'review' || busy ? 'apply' : 'retry';
    const label = idle ? 'Review change' : busy ? 'Checking…' : phase === 'review' ? 'Apply change' : 'Retry';
    const current = active === 'standard' ? 'Standard step active' : 'Double step active';
    const proposal = candidate() === 'double' ? 'Switch from 10 to 20 px?' : 'Switch from 20 to 10 px?';
    const reason = phase === 'denied' ? 'Access denied. ' : phase === 'failed' ? 'Check failed. ' : '';
    const focus = !root.contains(document.activeElement) ? undefined : busy ? 'cancel' : key;
    void surface.render({ revision: ++revision, root: h('column', { key: 'provider' }, [
      h('text', { key: 'status', text: idle ? current : reason + proposal }),
      button(key, label, busy),
      !idle && button('cancel', 'Cancel'),
    ]) });
    if (focus) root.querySelector<HTMLElement>(`[data-loop-key="${focus}"]`)!.focus();
    presented();
  }

  async function apply() {
    const request = pending = new AbortController();
    const proposed = candidate();
    render('pending');
    let allowed: boolean;
    try { allowed = await check(proposed, request.signal); }
    catch {
      if (pending !== request) return;
      pending = undefined;
      return render('failed');
    }
    if (pending !== request) return;
    pending = undefined;
    if (!allowed) return render('denied');
    activate(proposed);
    active = proposed;
    render('idle');
  }

  function cancel() {
    pending?.abort();
    pending = undefined;
  }
  function escape(event: KeyboardEvent) {
    if (event.key === 'Escape' && phase !== 'idle' && !event.isComposing) {
      event.preventDefault();
      root.querySelector<HTMLButtonElement>('[data-loop-key="cancel"]')!.click();
    }
  }
  root.addEventListener('keydown', escape);
  render('idle');
  async function listen() {
    for (;;) {
      const event = await surface.nextEvent();
      if (!event) return;
      if (event.revision !== revision || event.type !== 'activate') continue;
      record(event);
      if (event.key === 'review') render('review');
      else if (event.key === 'cancel') {
        cancel();
        render('idle');
      } else if (!pending) void apply();
    }
  }
  void listen();
  return {
    event: surface.event,
    inspect: surface.inspect,
    dispose() {
      revision++;
      cancel();
      root.removeEventListener('keydown', escape);
      surface.dispose();
    },
  };
}
