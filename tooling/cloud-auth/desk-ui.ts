import { h, type UiNode } from '@loop-kit/ui';
import type { DeskCommand, DeskView, PairSelection, PairApproval } from './contracts';
import { createRegistry, type RegistryRequest } from './registry-ui';

export type DeskAction = DeskCommand | RegistryRequest | ({ action: 'preview' } & PairSelection) | ({ action: 'approve' } & PairApproval);

export const text = (key: string, text: string) => h('text', { key, text });

const projectPageSize = 10;
const pageStart = (index: number, size: number) => Math.floor(Math.max(0, index) / size) * size;
const activityLabels = new Map([
  ['organization', 'Create organization'], ['project', 'Create project'], ['invite', 'Invite viewer'],
  ['remove', 'Remove member'], ['role', 'Change role'], ['github-import', 'Import from GitHub'],
  ['registry-list', 'List releases'], ['registry-publish', 'Publish release'], ['registry-fork', 'Fork release'],
  ['registry-withdraw', 'Withdraw release'], ['registry-fetch', 'Fetch release'],
  ['registry-stage', 'Stage upload'], ['registry-discard', 'Reset upload'], ['registry-commit', 'Check upload'],
  ['registry-preview', 'Review Registry request'], ['registry-approve', 'Approve Registry request'],
]);

function timestamp(ms?: number) {
  if (ms === undefined || !Number.isSafeInteger(ms) || ms < 0 || ms > 8.64e15) return 'Unknown';
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
}

function releaseLimit(bytes?: number) {
  if (!bytes || !Number.isSafeInteger(bytes) || bytes < 0) return 'Unknown';
  return bytes % 1024 ? `${bytes} bytes` : `${bytes / 1024} KiB`;
}

function activityRow({ action, at, status }: NonNullable<DeskView['events']>[number], index: number) {
  const key = `event-${index}`;
  const ok = status >= 200 && status < 300;
  const result = ok ? 'Succeeded' : status === 403 ? 'Denied' : status === 409 ? 'Conflict' : 'Failed';
  return h('row', { key }, text(`${key}-action`, activityLabels.get(action) ?? 'Other activity'),
    text(`${key}-time`, timestamp(at)), text(`${key}-${ok ? 'success' : 'failure'}`, `${result} (HTTP ${status})`));
}

// Keys are local to this frame. Never interpret a DOM key as an organization or principal.
export function createDesk(root: HTMLElement, redraw: () => void, submit: (command: DeskAction) => void) {
  let preview: PairApproval | undefined;
  const actions = new Map<string, () => void>();
  const pages = new Map<string, number>();
  let confirming = '';
  const drafts = new Map<string, string>();

  const registry = createRegistry(root, redraw, submit);

  function reset() {
    registry.reset();
    actions.clear();
    pages.clear();
    drafts.clear();
    preview = undefined;
    confirming = '';
  }

  function reconcile(previous: DeskView | undefined, next: DeskView, saved?: DeskCommand) {
    confirming = '';
    if (previous?.context !== next.context) return reset();
    const roles = new Map(next.organizations.map(org => [org.id, org.role]));
    if (previous.organizations.some(org => roles.get(org.id) !== org.role)) return reset();
    registry.reconcile(previous, next);
    if (saved?.action === 'organization') {
      drafts.delete('organization-input');
      const created = next.organizations.findIndex(org => org.name === saved.name && org.role === 'owner');
      if (created >= 0) {
        pages.set('organizations', created);
        return `org-${next.organizations[created]!.id}-project-input`;
      }
    }
    if (saved?.action === 'project' || saved?.action === 'invite') {
      const org = next.organizations.find(org => org.id === saved.orgId);
      drafts.delete(`org-${saved.orgId}-${saved.action}-input`);
      if (org && saved.action === 'project') {
        const created = org.projects.findIndex(project => project.name === saved.name);
        if (created >= 0) {
          pages.set(`org-${org.id}-files`, pageStart(created, projectPageSize));
          return `org-${org.id}-${created}-project`;
        }
      }
    }
  }

  function render(view: DeskView, disabled: boolean) {
    actions.clear();
    function button(key: string, caption: string, activate: () => void, label = caption) {
      actions.set(key, activate);
      return h('button', { key, text: caption, label, disabled });
    }

    function form(key: string, label: string, caption: string, command: (value: string) => DeskCommand) {
      const input = `${key}-input`;
      return h('column', { key: `${key}-form` }, text(`${key}-label`, label),
        h('row', { key: `${key}-controls` }, h('input', { key: input, label, value: drafts.get(input) ?? '', disabled }),
          button(`${key}-submit`, caption, () => {
            const field = root.querySelector<HTMLInputElement>(`[data-loop-key="${input}"]`)!;
            const value = field.value.trim();
            const change = command(value);
            const invite = change.action === 'invite';
            const error = invite ? (!value || value !== field.value ? 'Enter the exact account ID, without extra spaces.' : '')
              : (!value || value.length > 64 ? 'Use a name with 1 to 64 characters.' : '');
            field.setCustomValidity(error);
            if (field.reportValidity()) submit(change);
          })));
    }

    function jump(key: string) {
      confirming = '';
      redraw();
      const target = root.querySelector<HTMLElement>(`[data-loop-key="${key}"]`)!;
      target.tabIndex = -1;
      target.focus();
      target.scrollIntoView?.({ block: 'start' });
    }

    // Keep one organization in the frame so a full roster, releases and activity fit together.
    function page<T>(key: string, kind: string, items: T[], size: number, row: (item: T, index: number) => UiNode) {
      const start = Math.min(pages.get(key) ?? 0, pageStart(items.length - 1, size));
      const go = (offset: number) => { pages.set(key, offset); jump(key); };
      const pager = items.length > size && h('row', { key: `${key}-pager` },
        start > 0 && button(`${key}-back`, 'Previous', () => go(start - size), `Previous ${kind}`),
        text(`${key}-count`, size === 1 ? `${start + 1} of ${items.length}` : `${start + 1}–${Math.min(start + size, items.length)} of ${items.length}`),
        start + size < items.length && button(`${key}-next`, 'Next', () => go(start + size), `Next ${kind}`));
      const rows = items.slice(start, start + size).map((item, i) => row(item, start + i));
      return h('column', { key }, key === 'organizations' ? [pager, ...rows] : [...rows, pager]);
    }

    const orgs = view.organizations;
    const current = orgs[Math.min(pages.get('organizations') ?? 0, orgs.length - 1)];
    const projects = current?.projects.length ? current : orgs.find(org => org.projects.length) ?? current;
    const owner = current?.role === 'owner' ? current : orgs.find(org => org.role === 'owner');
    const binding = view.registry;
    const bound = orgs.find(org => org.id === binding?.orgId);
    const projectIndex = bound?.projects.findIndex(project => project.id === binding?.projectId) ?? -1;
    const events = view.events ?? [];

    const organization = form('organization', 'Organization name', 'Create organization', name => ({ action: 'organization', name }));
    return h('column', { key: 'desk' },
      !current && h('row', { key: 'overview' },
        h('column', { key: 'intro' },
          text('step', 'Step 1 of 2'),
          text('organizations-title', 'Start your first project'),
          text('guide', 'Name the organization that will own your project. You can work alone or invite teammates later.')),
        organization,
        text('join-hint', 'Joining a team? Share your account ID above with the organization owner. Choose Refresh after they invite you.')),
      current && text('organizations-title', 'Organizations'),
      current && h('row', { key: 'desk-nav' },
        projects && button('nav-projects', 'Projects', () => {
          pages.set('organizations', orgs.indexOf(projects));
          jump(`org-${projects.id}-projects-title`);
        }, `Projects in ${projects.name}`),
        owner && button('nav-members', 'Members', () => {
          pages.set('organizations', orgs.indexOf(owner));
          jump(`org-${owner.id}-members-title`);
        }, `Members in ${owner.name}`),
        bound && projectIndex >= 0 && button('nav-registry', 'Registry', () => {
          pages.set('organizations', orgs.indexOf(bound));
          pages.set(`org-${bound.id}-files`, pageStart(projectIndex, projectPageSize));
          jump('registry-title');
        }, `Registry for ${bound.projects[projectIndex]!.name} in ${bound.name}`),
        button('nav-activity', 'My activity', () => { pages.delete('activity'); jump('activity-title'); }),
        button('nav-new', 'New organization', () => jump('new-title'))),
      page('organizations', 'organization', orgs, 1, org => {
        const key = `org-${org.id}`;
        const target = { orgId: org.id, version: org.version };
        const owner = org.role === 'owner';
        return h('column', { key },
          h('row', { key: `${key}-header` }, text(`${key}-name`, org.name), text(`${key}-role`, org.role)),
          h('row', { key: `${key}-sections` },
            h('column', { key: `${key}-projects` },
              owner && !org.projects.length && text('step', 'Step 2 of 2'),
              text(`${key}-projects-title`, org.role !== 'viewer' && !org.projects.length ? 'Name the first project' : 'Projects'),
              org.role !== 'viewer' && !org.projects.length && text('project-guide', 'Try “Level editor”. This saves the name in Loop Cloud. Your local files stay on your device.'),
              !org.projects.length && org.role === 'viewer' && text(`${key}-empty`, 'No projects yet.'),
              page(`${key}-files`, 'projects', org.projects, projectPageSize, (project, j) => {
                const name = text(`${key}-${j}-project`, project.name);
                const pair = view.pairing?.orgId === org.id && view.pairing.projectId === project.id;
                const pin = preview;
                return h('column', { key: `${key}-${j}-entry` }, name,
                  (owner || (org === bound && j === projectIndex && org.role === 'editor')) && text(`${key}-${j}-hint`, `Project ID: ${project.id}`),
                  binding && org === bound && j === projectIndex && h('row', { key: 'registry-facts' },
                    text('registry-limit', `Release limit: ${releaseLimit(binding.maxBytes)}`),
                    text('registry-restored', `Last restore (operator report): ${timestamp(binding.restoredAt)}`)),
                  registry.render(view, org, project.id, disabled, button, page),
                  pair && h('column', { key: 'pair' },
                  text('pair-hint', 'Only enter a code from your own terminal. Sign out to revoke access.'),
                  pin ? h('column', { key: 'pair-review' }, text('pair-repo', `Import from ${pin.repo}`),
                    text('pair-sha', pin.revision), text('pair-limit', 'Read this revision only. GitHub keeps write access.'),
                    h('row', { key: 'pair-controls' },
                      button('pair-cancel', 'Cancel', () => { preview = undefined; redraw(); }),
                      button('pair-approve', 'Approve import', () => submit({ ...pin, action: 'approve' }))))
                    : h('column', { key: 'pair-entry' }, text('pair-label', 'CLI pairing code'),
                      h('row', { key: 'pair-controls' }, h('input', { key: 'pair-code', label: 'CLI pairing code', disabled, value: drafts.get('pair-code') ?? '' }),
                        button('pair-preview', 'Review import', () => submit({ ...target, action: 'preview', projectId: project.id,
                          userCode: (drafts.get('pair-code') ?? '').trim().toUpperCase() }))))));
              }),
              org.role === 'viewer' ? text(`${key}-hint`, 'View only. Ask an owner for editor access to create projects.')
                : form(`${key}-project`, org.projects.length ? 'New project name' : 'Project name', 'Create project', name => ({ ...target, action: 'project', name }))),
            owner && h('column', { key: `${key}-members` }, text(`${key}-members-title`, 'Members'),
              text(`${key}-hint`, 'Ask your teammate for their account ID from the top of their desk. Check they’re in the same account group. Viewer access starts immediately.'),
              form(`${key}-invite`, 'Teammate’s account ID', 'Invite viewer', principal => ({ ...target, action: 'invite', principal })),
              page(`${key}-roster`, 'members', org.members, 6, ({ principal, role }, j) => {
                const id = `${key}-${j}`;
                const next = role === 'viewer' ? 'editor' : 'viewer';
                const confirm = (value: string) => {
                  confirming = value;
                  redraw();
                  root.querySelector<HTMLElement>(`[data-loop-key="${id}-${value ? 'cancel' : 'remove'}"]`)?.focus();
                };
                return h('row', { key: `${id}-member` },
                  h('column', { key: `${id}-identity` }, text(`${id}-principal`, principal), text(`${id}-role`, role)),
                  role !== 'owner' && (confirming === id
                    ? [button(`${id}-cancel`, 'Cancel', () => confirm('')),
                        button(`${id}-confirm`, 'Confirm removal', () => submit({ ...target, action: 'remove', principal }), `Confirm removal: ${principal}`)]
                    : [button(`${id}-change`, `Make ${next}`, () => submit({ ...target, action: 'role', principal, role: next }), `Make ${next}: ${principal}`),
                        button(`${id}-remove`, 'Remove', () => confirm(id), `Remove: ${principal}`)]));
              }))),
          text(`${key}-identifier`, `Organization ID: ${org.id}`));
      }),
      current && h('column', { key: 'new-organization' }, text('new-title', 'New organization'), organization),
      h('column', { key: 'personal-activity' },
        text('activity-title', 'My recent activity'),
        !events.length && text('activity-empty', view.events ? 'No recent activity for your account.' : 'Activity unavailable.'),
        page('activity', 'events', events, 6, activityRow)));
  }

  return { render, reconcile, reset, registry, review(pin?: PairApproval) { preview = pin; drafts.delete('pair-code'); },
    activate: (key: string) => actions.get(key)?.(),
    remember(input: HTMLInputElement) {
      const key = input.dataset.loopKey;
      if (!key || input.type === 'file') return;
      if (key.startsWith('registry-')) registry.remember(key, input.value);
      else drafts.set(key, input.value);
    },
  };
}

// Add native semantics that aren't part of Loop's portable node vocabulary.
export function decorate(root: HTMLElement) {
  for (const element of root.querySelectorAll<HTMLElement>('[data-loop-key]')) {
    const key = element.dataset.loopKey!;
    if (key === 'desk-nav') {
      element.setAttribute('role', 'navigation');
      element.setAttribute('aria-label', 'Cloud desk');
    }
    if (key === 'registry-facts') element.id = key;
    if (key === 'registry-title') element.setAttribute('aria-describedby', 'registry-facts');
    if (/^org-[a-f0-9-]{36}$/.test(key)) {
      element.setAttribute('role', 'region');
      element.setAttribute('aria-labelledby', `${key}-name`);
    }
    if (key === 'title' || key.endsWith('-title') || key.endsWith('-name')) {
      element.id = key;
      element.setAttribute('role', 'heading');
      element.setAttribute('aria-level', key === 'title' ? '1' : key === 'organizations-title' || key === 'activity-title' || key === 'retry-title' || key === 'new-title' ? '2'
        : key.endsWith('-name') ? '3' : key === 'registry-title' ? '5' : '4');
    }
    if (element instanceof HTMLInputElement) {
      if (element.type === 'file') continue;
      element.maxLength = key.endsWith('-invite-input') || key === 'registry-world-input' ? 128 : 64;
      element.autocomplete = 'off';
      element.spellcheck = false;
    }
  }
}
