import { h } from '@loop-kit/ui';
import { createDomSurface } from '@loop-kit/host-browser';
import type { Action, View } from './manager';

const labels: Record<Action, string> = {
  acquire: 'Acquire', configure: 'Configure 20 px', configureCompact: 'Configure 10 px', bind: 'Bind', authorize: 'Authorize',
  activate: 'Activate', revoke: 'Revoke', restore: 'Restore', inspect: 'Inspect',
};
const line = (key: string, text: string) => h('text', { key, text });

/** The host supplies its own policy and theme. Only current, offered actions reach it. */
export function mountManager(root: HTMLElement, initial: View, run: (action: Action, revision: number) => View) {
  // Keep programmatic clicks out of the human path, including scripted replay.
  function guard(event: Event) {
    if (!event.isTrusted) event.stopImmediatePropagation();
  }
  root.addEventListener('click', guard, true);
  const surface = createDomSurface({ root });
  let frame = -1;
  function present(view: View) {
    const focus = root.contains(document.activeElement);
    void surface.render({ revision: ++frame, root: h('column', { key: 'manager' }, [
      line('active', `Generation ${view.generation} · ${view.active}`),
      line('phase', view.phase),
      h('column', { key: 'details' }, view.details.map((text, i) => line('detail-' + i, text))),
      line('message', view.message),
      h('row', { key: 'actions' }, view.actions.filter(key => key !== 'inspect').map(key =>
        h('button', { key, label: labels[key], text: labels[key] }))),
      line('logTitle', 'Audit record'),
      h('column', { key: 'audit' }, view.audit.length
        ? view.audit.map((text, i) => line('entry-' + i, text))
        : [line('empty', 'No changes yet.')]),
    ]) });
    if (focus && !root.contains(document.activeElement)) root.querySelector('button')?.focus();
  }
  async function listen(view: View) {
    present(view);
    for (;;) {
      const event = await surface.nextEvent();
      if (!event) return;
      if (event.revision !== frame || event.type !== 'activate') continue;
      const action = view.actions.find(key => key === event.key);
      if (!action) continue;
      view = run(action, view.revision);
      present(view);
    }
  }
  void listen(initial);
  return () => {
    frame++;
    root.removeEventListener('click', guard, true);
    surface.dispose();
  };
}
