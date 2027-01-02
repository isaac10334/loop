import { expect, test } from 'bun:test';
import { validateDomFrame } from '@loop-kit/host-browser';
import { h, type UiNode } from '@loop-kit/ui';
import type { DeskView, Role } from './contracts';
import { createDesk, type DeskAction } from './desk-ui';

const at = Date.UTC(2026, 11, 1, 3, 4, 5);
function organization(role: Role): DeskView['organizations'][number] {
  return { id: crypto.randomUUID(), name: 'Workshop', role, version: 4,
    projects: Array.from({ length: 32 }, (_, i) => ({ id: crypto.randomUUID(), name: `Saved project ${i}` })),
    members: Array.from({ length: 24 }, (_, i) => ({ principal: `user-${i}`, role: 'viewer' })) };
}

// Keep the real Loop frame and action map, stubbing only the browser focus target.
function fixture(view: DeskView) {
  const nodes = new Map<string, UiNode>();
  const focused: string[] = [];
  const sent: DeskAction[] = [];
  const root = { querySelector(selector: string) {
    const key = selector.split('"')[1]!;
    return nodes.has(key) ? { focus() { focused.push(key); } } : null;
  } } as unknown as HTMLElement;
  const desk = createDesk(root, render, command => sent.push(command));
  function render() {
    nodes.clear();
    const frame = h('column', { key: 'card' }, h('column', { key: 'content' }, desk.render(view, false)));
    validateDomFrame({ revision: 0, root: frame });
    (function visit(node: UiNode) { nodes.set(node.key, node); node.children?.forEach(visit); })(frame);
  }
  render();
  return { desk, click: desk.activate, nodes, focused, sent, render };
}

const session = { principal: 'person', tenant: 'tenant', expiresAt: at + 1_000_000, context: 'context' };

test('a new owner moves from organization to project without uploading or inviting anyone', () => {
  const view: DeskView = { ...session, organizations: [] };
  const f = fixture(view);
  expect(f.nodes.get('step')?.text).toBe('Step 1 of 2');
  expect(f.nodes.get('join-hint')?.text).toContain('Refresh');
  expect(f.nodes.has('nav-new')).toBe(false);
  expect(f.nodes.has('nav-activity')).toBe(false);
  expect(f.nodes.get('join-hint')?.text).toContain('account ID');
  const org = { ...organization('owner'), projects: [] };
  const empty = { ...view };
  view.organizations = [org];
  expect(f.desk.reconcile(empty, view, { action: 'organization', name: org.name })).toBe(`org-${org.id}-project-input`);
  f.render();
  expect(f.nodes.get('step')?.text).toBe('Step 2 of 2');
  expect(f.nodes.get('project-guide')?.text).toContain('local files');
  f.click('nav-new');
  expect(f.focused.at(-1)).toBe('new-title');
  const before = { ...view };
  const project = { id: crypto.randomUUID(), name: 'Level editor' };
  view.organizations = [{ ...org, projects: [project] }];
  const target = f.desk.reconcile(before, view, { action: 'project', name: project.name, orgId: org.id, version: org.version });
  f.render();
  expect(target && f.nodes.get(target)?.text).toBe(project.name);
  expect(f.nodes.has('step')).toBe(false);
  expect(f.sent).toHaveLength(0);
});

test('jumps reach off-page projects, owner roster and the exact Registry binding without submitting', () => {
  const viewer = { ...organization('viewer'), projects: [] };
  const owner = organization('owner');
  const binding = { orgId: owner.id, projectId: owner.projects[25]!.id };
  const view: DeskView = { ...session, organizations: [viewer, organization('editor'), owner],
    registry: { ...binding, maxBytes: 256 * 1024, restoredAt: at }, pairing: binding };
  const f = fixture(view);
  expect(f.nodes.has('registry')).toBe(false);
  f.click('nav-projects');
  expect(f.focused.at(-1)).toBe(`org-${view.organizations[1]!.id}-projects-title`);
  f.click('nav-members');
  expect(f.focused.at(-1)).toBe(`org-${owner.id}-members-title`);
  expect(f.nodes.get(`org-${owner.id}-0-principal`)?.text).toBe('user-0');
  f.click('organizations-back');
  f.click('nav-registry');
  expect(f.focused.at(-1)).toBe('registry-title');
  expect(f.nodes.get(`org-${owner.id}-25-project`)?.text).toBe('Saved project 25');
  expect(f.nodes.get('registry-limit')?.text).toContain('256 KiB');
  expect(f.nodes.get('registry-restored')?.text).toContain('2026-12-01 03:04:05 UTC');
  expect(f.nodes.has('pair-code')).toBe(true);
  expect(f.sent).toHaveLength(0);
  f.click('registry-list');
  const list = { ...binding, action: 'registry', version: 4, command: { action: 'list' } } as const;
  expect(f.sent).toEqual([list]);
  // Validate all nested pagers together, including a full page of releases with lineage.
  view.events = Array.from({ length: 18 }, () => ({ at, action: 'registry-list', status: 200 }));
  f.desk.registry.complete(list, { releases: Array.from({ length: 8 }, (_, i) => ({
    name: 'a'.repeat(64), version: String(i), world: 'w'.repeat(128), capabilities: [],
    releaseId: String(i).repeat(32), digest: 'b'.repeat(64), parent: { releaseId: 'a'.repeat(32), digest: 'c'.repeat(64) },
  })) });
  f.render();
  f.click('registry-releases-next');
  expect(f.nodes.has('registry-5-parent-digest')).toBe(true);
});

test('a new organization and project are visible immediately even beyond the first page', () => {
  const view: DeskView = { ...session, organizations: [organization('viewer')] };
  const f = fixture(view);
  const owner = organization('owner');
  const previous = { ...view };
  view.organizations = [...view.organizations, owner];
  f.desk.reconcile(previous, view, { action: 'organization', name: owner.name });
  f.render();
  expect(f.nodes.has(`org-${owner.id}-projects-title`)).toBe(true);
  const next = { ...owner, version: 5, projects: [...owner.projects, { id: crypto.randomUUID(), name: 'New project' }] };
  const beforeSave = { ...view };
  view.organizations = [previous.organizations[0]!, next];
  f.desk.reconcile(beforeSave, view, { action: 'project', orgId: owner.id, version: 4, name: 'New project' });
  f.render();
  expect(f.nodes.get(`org-${owner.id}-32-project`)?.text).toBe('New project');
});

test('no owner controls or stale Registry targets; missing evidence is explicit', () => {
  const viewer = organization('viewer');
  const view: DeskView = { ...session, organizations: [viewer], registry: { orgId: viewer.id, projectId: viewer.projects[0]!.id } };
  const f = fixture(view);
  expect(f.nodes.has('nav-members')).toBe(false);
  expect(f.nodes.has('step')).toBe(false);
  expect(f.nodes.has('project-guide')).toBe(false);
  expect(f.nodes.has(`org-${viewer.id}-project-input`)).toBe(false);
  expect(f.nodes.has(`org-${viewer.id}-roster`)).toBe(false);
  expect(f.nodes.get('registry-restored')?.text).toBe('Last restore (operator report): Unknown');
  expect(f.nodes.get('registry-limit')?.text).toContain('Unknown');
  expect(f.nodes.get('activity-empty')?.text).toContain('unavailable');
  view.registry!.projectId = 'missing';
  view.events = [];
  f.render();
  expect(f.nodes.has('nav-registry')).toBe(false);
  expect(f.nodes.has('registry-facts')).toBe(false);
  expect(f.nodes.get('activity-empty')?.text).toContain('No recent activity');
  for (const key of ['nav-members', 'nav-registry', 'registry-list']) f.click(key);
  expect(f.sent).toHaveLength(0);
  expect(f.focused).toHaveLength(0);
});

test('personal activity is paged, uses Unix milliseconds and shows HTTP outcomes without echoing arbitrary fields', () => {
  const events = Array.from({ length: 1000 }, (_, i) => ({ at: at - i * 1000, action: 'registry-publish', status: 200 }));
  events[1] = { at, action: 'github-import', status: 403 };
  events[2] = { at, action: 'role', status: 409 };
  events[3] = { at, action: 'unrecognized-private-data', status: 503 };
  const f = fixture({ ...session, organizations: Array.from({ length: 12 }, () => organization('owner')), events });
  expect(f.nodes.get('event-0-time')?.text).toBe('2026-12-01 03:04:05 UTC');
  expect(f.nodes.get('event-0-action')?.text).toBe('Publish release');
  expect(f.nodes.get('event-0-success')?.text).toContain('HTTP 200');
  expect(f.nodes.get('event-1-action')?.text).toBe('Import from GitHub');
  expect(f.nodes.get('event-1-failure')?.text).toBe('Denied (HTTP 403)');
  expect(f.nodes.get('event-2-failure')?.text).toBe('Conflict (HTTP 409)');
  expect(f.nodes.get('event-3-action')?.text).toBe('Other activity');
  expect(f.nodes.has('event-6')).toBe(false);
  f.click('activity-next');
  expect(f.nodes.has('event-6')).toBe(true);
  f.click('nav-activity');
  expect(f.focused.at(-1)).toBe('activity-title');
  expect(f.nodes.has('event-0')).toBe(true);
  expect(f.sent).toHaveLength(0);
});
