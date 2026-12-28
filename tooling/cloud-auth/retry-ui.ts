import { h, type UiNode } from '@loop-kit/ui';
import { retryId as uuid, type DeskView, type ForkRetry } from './contracts';

const label = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const text = (key: string, text: string) => h('text', { key, text });
const title = (fork: ForkRetry) => `${fork.name}@${fork.version}`;

function valid(fork: ForkRetry) {
  return typeof fork?.id === 'string' && uuid.test(fork.id) &&
    typeof fork.name === 'string' && label.test(fork.name) && typeof fork.version === 'string' && label.test(fork.version) &&
    typeof fork.parent?.releaseId === 'string' && /^[0-9a-f]{32}$/.test(fork.parent.releaseId) &&
    typeof fork.parent.digest === 'string' && /^[0-9a-f]{64}$/.test(fork.parent.digest) &&
    Number.isSafeInteger(fork.at) && fork.at >= 0 && Number.isFinite(new Date(fork.at).getTime());
}

function savedForks(view: DeskView) {
  const binding = view.registry;
  if (!binding?.orgId || !binding.projectId) return;
  const org = view.organizations.find(o => o.id === binding.orgId);
  if (!org?.name || (org.role !== 'owner' && org.role !== 'editor')) return;
  const project = org.projects.find(p => p.id === binding.projectId);
  const { retries } = binding;
  // The desk keeps the three latest attempts. Never choose between ambiguous IDs.
  if (!project?.name || !Array.isArray(retries) || !retries.length || retries.length > 3 ||
      !retries.every(valid) || new Set(retries.map(f => f.id)).size !== retries.length) return;
  return { retries, target: `Project: ${org.name} / ${project.name} (${project.id})` };
}

// A fragment can select a review, never supply fork parameters or authorize a write.
export function createRetry(root: HTMLElement, redraw: () => void, submit: (id: string) => void) {
  const { location } = root.ownerDocument;
  const actions = new Map<string, () => void>();
  const find = (key: string) => root.querySelector<HTMLElement>(`[data-loop-key="${key}"]`);
  let fragment = '';

  function render(view: DeskView, disabled: boolean): UiNode | undefined {
    actions.clear();
    fragment = location.hash;
    const saved = savedForks(view);
    const reviewing = fragment.startsWith('#retry=');
    if (!reviewing && !saved) return;
    const target = saved && text('retry-target', saved.target);
    const retries = saved?.retries ?? [];

    function button(key: string, caption: string, label: string, action: () => void) {
      if (!disabled) actions.set(key, action);
      return h('button', { key, text: caption, label, disabled });
    }
    const heading = text('retry-title', reviewing ? 'Review private fork' : 'Recent failed private forks');
    if (!reviewing) {
      return h('column', { key: 'retry' }, heading, target, retries.map(fork => {
        const { id } = fork;
        const time = when.format(fork.at);
        return h('row', { key: `retry-row-${id}` }, text(`retry-label-${id}`, title(fork)), text(`retry-time-${id}`, time),
          button(`retry-review-${id}`, 'Review', `Review ${title(fork)} from ${time}`, () => { location.hash = `#retry=${id}`; }));
      }));
    }

    const selection = fragment.slice('#retry='.length);
    const fork = uuid.test(selection) ? retries.find(f => f.id === selection) : undefined;
    const returnKey = fork ? `retry-review-${fork.id}` : 'refresh';
    const cancel = button('retry-cancel', 'Cancel', 'Cancel fork review', () => {
      location.hash = '';
      redraw();
      find(returnKey)?.focus();
    });
    if (!fork) return h('column', { key: 'retry' }, heading,
      text('retry-unavailable', 'This retry is unavailable. Refresh to check your recent failed forks.'), cancel);

    const { id } = fork;
    return h('column', { key: 'retry' }, heading, target,
      h('column', { key: 'retry-selected' }, text('retry-fork', title(fork)),
        text('retry-parent-id', `Parent release ID: ${fork.parent.releaseId}`),
        text('retry-parent-digest', `Parent SHA-256: ${fork.parent.digest}`)),
      text('retry-caution', 'The first attempt may have succeeded. Refresh releases and compare the parent pin before retrying. A retry can only create a new release, never overwrite one.'),
      h('row', { key: 'retry-actions' }, cancel,
        button(`retry-submit-${id}`, 'Retry fork', `Retry fork: ${title(fork)}`, () => submit(id))));
  }

  function activate(key: string): boolean {
    const action = actions.get(key);
    if (!action || location.hash !== fragment) return false;
    actions.clear();
    action();
    return true;
  }
  function focus() {
    if (location.hash === fragment && actions.has('retry-cancel')) find('retry-cancel')?.focus();
  }
  return { render, activate, focus };
}
