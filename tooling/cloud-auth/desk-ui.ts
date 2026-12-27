import { h, type UiNode } from '@loop-kit/ui';
import type { DeskCommand, DeskView } from './contracts';

export const text = (key: string, text: string) => h('text', { key, text });

// Keys are local to this frame. Never interpret a DOM key as an organization or principal.
export function createDesk(root: HTMLElement, redraw: () => void, submit: (command: DeskCommand) => void) {
  const actions = new Map<string, () => void>();
  const pages = new Map<string, number>();
  let confirming = '';
  let retainInputs = false;

  function render(view: DeskView, disabled: boolean) {
    const drafts = new Map<string, string>();
    if (retainInputs) {
      for (const input of root.querySelectorAll('input')) drafts.set(input.dataset.loopKey!, input.value);
    }
    retainInputs = true;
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
            const error = invite ? (!value || value !== field.value ? 'Enter the exact principal, without extra spaces.' : '')
              : (!value || value.length > 64 ? 'Use a name with 1 to 64 characters.' : '');
            field.setCustomValidity(error);
            if (field.reportValidity()) submit(change);
          })));
    }

    // Bound the number of nodes in a semantic DOM frame, even for long rosters.
    function page<T>(key: string, kind: string, items: T[], size: number, row: (item: T, index: number) => UiNode) {
      const start = Math.min(pages.get(key) ?? 0, Math.max(0, Math.floor((items.length - 1) / size) * size));
      const go = (offset: number) => {
        pages.set(key, offset);
        confirming = '';
        redraw();
        const list = root.querySelector<HTMLElement>(`[data-loop-key="${key}"]`)!;
        list.tabIndex = -1;
        list.focus();
      };
      return h('column', { key }, items.slice(start, start + size).map((item, i) => row(item, start + i)),
        items.length > size && h('row', { key: `${key}-pager` },
          start > 0 && button(`${key}-back`, 'Previous', () => go(start - size), `Previous ${kind}`),
          text(`${key}-count`, `${start + 1}–${Math.min(start + size, items.length)} of ${items.length}`),
          start + size < items.length && button(`${key}-next`, 'Next', () => go(start + size), `Next ${kind}`)));
    }

    return h('column', { key: 'desk' },
      h('row', { key: 'overview' }, h('column', { key: 'intro' },
        text('organizations-title', 'Organizations'),
        text('guide', view.organizations.length ? 'Projects and access are managed per organization.'
          : 'No organizations yet. Create one to start a project, or share your principal with an owner.')),
      form('organization', 'Organization name', 'Create organization', name => ({ action: 'organization', name }))),
      page('organizations', 'organizations', view.organizations, 3, (org, i) => {
        const key = `org-${i}`;
        const target = { orgId: org.id, version: org.version };
        const owner = org.role === 'owner';
        return h('column', { key },
          h('row', { key: `${key}-header` }, text(`${key}-name`, org.name), text(`${key}-role`, org.role)),
          text(`${key}-identifier`, `Organization ID: ${org.id}`),
          h('row', { key: `${key}-sections` },
            h('column', { key: `${key}-projects` }, text(`${key}-projects-title`, 'Projects'),
              org.role === 'viewer' ? text(`${key}-hint`, 'View only. Ask an owner for editor access to create projects.')
                : form(`${key}-project`, 'Project name', 'Create project', name => ({ ...target, action: 'project', name })),
              !org.projects.length && text(`${key}-empty`, 'No projects yet.'),
              page(`${key}-files`, 'projects', org.projects, 10, (project, j) => text(`${key}-${j}-project`, project.name))),
            owner && h('column', { key: `${key}-members` }, text(`${key}-members-title`, 'Members'),
              text(`${key}-hint`, 'Use the exact principal of an account in your tenant. Viewer access starts immediately.'),
              form(`${key}-invite`, 'Principal', 'Invite viewer', principal => ({ ...target, action: 'invite', principal })),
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
              }))));
      }));
  }

  return { render, activate: (key: string) => actions.get(key)?.(), reset() {
    actions.clear();
    pages.clear();
    retainInputs = false;
    confirming = '';
  } };
}

// Add native semantics that aren't part of Loop's portable node vocabulary.
export function decorate(root: HTMLElement) {
  for (const element of root.querySelectorAll<HTMLElement>('[data-loop-key]')) {
    const key = element.dataset.loopKey!;
    if (/^org-\d+$/.test(key)) {
      element.setAttribute('role', 'region');
      element.setAttribute('aria-labelledby', `${key}-name`);
    }
    if (key === 'title' || key.endsWith('-title') || key.endsWith('-name')) {
      element.id = key;
      element.setAttribute('role', 'heading');
      element.setAttribute('aria-level', key === 'title' ? '1' : key === 'organizations-title' ? '2' : key.endsWith('-name') ? '3' : '4');
    }
    if (element instanceof HTMLInputElement) {
      element.autocomplete = 'off';
      element.spellcheck = false;
    }
  }
}
