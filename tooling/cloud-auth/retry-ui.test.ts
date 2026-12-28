import { expect, test } from 'bun:test';
import { validateDomFrame } from '@loop-kit/host-browser';
import { h, type UiNode } from '@loop-kit/ui';
import type { DeskView, ForkRetry } from './contracts';
import { createRetry } from './retry-ui';

const id = '12345678-1234-4234-8234-123456789abc';
const other = '12345678-1234-4234-8234-123456789def';
const parent = { releaseId: 'a'.repeat(32), digest: 'b'.repeat(64) };
const fork: ForkRetry = { id, parent, at: 1_800_000_000_000, name: 'counter', version: '1.0' };

function fixture(hash = '') {
  const view: DeskView = { principal: 'person', tenant: 'tenant', expiresAt: Date.now() + 60_000, context: 'context',
    registry: { orgId: 'org', projectId: 'bound', retries: [structuredClone(fork)] },
    organizations: [{ id: 'org', name: 'Studio', role: 'editor', version: 3, members: [],
      projects: [{ id: 'other', name: 'Other' }, { id: 'bound', name: 'Tools' }] }] };
  const location = { hash };
  const sent: string[] = [];
  const focused: string[] = [];
  const nodes = new Map<string, UiNode>();
  const root = { ownerDocument: { location }, querySelector(selector: string) {
    const key = selector.split('"')[1]!;
    return nodes.has(key) ? { focus() { focused.push(key); } } : null;
  } } as unknown as HTMLElement;
  const retry = createRetry(root, render, id => sent.push(id));
  function render(disabled = false) {
    nodes.clear();
    const frame = h('column', { key: 'content' }, retry.render(view, disabled));
    validateDomFrame({ revision: 0, root: frame });
    (function visit(node: UiNode) { nodes.set(node.key, node); node.children?.forEach(visit); })(frame);
  }
  render();
  return { view, location, nodes, sent, focused, ...retry, redraw: render };
}

test('review selects a saved fork, focuses Cancel and returns to the initiating control without submitting', () => {
  const f = fixture();
  f.focus();
  expect(f.focused).toEqual([]);
  expect(f.nodes.get('retry-target')?.text).toContain('Studio / Tools');
  expect(f.nodes.get(`retry-review-${id}`)?.label).toContain('counter@1.0');
  expect(f.activate(`retry-submit-${id}`)).toBe(false);
  expect(f.activate(`retry-review-${id}`)).toBe(true);
  expect(f.location.hash).toBe(`#retry=${id}`);
  f.redraw();
  f.focus();
  expect(f.focused).toEqual(['retry-cancel']);
  expect(f.nodes.get('retry-fork')?.text).toBe('counter@1.0');
  expect(f.nodes.get('retry-parent-id')?.text).toContain(parent.releaseId);
  expect(f.nodes.get('retry-parent-digest')?.text).toContain(parent.digest);
  expect(f.nodes.get('retry-caution')?.text).toContain('may have succeeded');
  expect(f.nodes.get('retry-caution')?.text).toContain('never overwrite');
  expect(f.activate('retry-cancel')).toBe(true);
  expect(f.location.hash).toBe('');
  expect(f.focused.at(-1)).toBe(`retry-review-${id}`);
  expect(f.activate(`retry-submit-${id}`)).toBe(false);
  expect(f.sent).toEqual([]);
});

test('disabled and removed list actions cannot change the fragment, even for an owner', () => {
  const f = fixture('#other');
  f.view.organizations[0]!.role = 'owner';
  f.redraw(true);
  expect(f.nodes.get(`retry-review-${id}`)?.disabled).toBe(true);
  expect(f.activate(`retry-review-${id}`)).toBe(false);
  f.view.registry!.retries = [{ ...fork, id: other }];
  f.redraw();
  expect(f.activate(`retry-review-${id}`)).toBe(false);
  expect(f.location.hash).toBe('#other');
  expect(f.activate(`retry-review-${other}`)).toBe(true);
  expect(f.location.hash).toBe(`#retry=${other}`);
  expect(f.sent).toEqual([]);
});

test('deep links and redraws never write; only the current, enabled review can submit its saved ID once', () => {
  const f = fixture(`#retry=${id}`);
  f.view.registry!.retries!.push({ ...fork, id: other, name: 'second' });
  f.redraw(true);
  expect(f.nodes.get(`retry-submit-${id}`)?.disabled).toBe(true);
  expect(f.activate('retry-cancel')).toBe(false);
  expect(f.activate(`retry-submit-${id}`)).toBe(false);
  f.redraw();
  f.location.hash = `#retry=${other}`;
  expect(f.activate(`retry-submit-${id}`)).toBe(false); // Before hashchange dispatch.
  f.redraw();
  expect(f.activate(`retry-submit-${id}`)).toBe(false);
  expect(f.sent).toEqual([]);
  expect(f.activate(`retry-submit-${other}`)).toBe(true);
  expect(f.activate(`retry-submit-${other}`)).toBe(false);
  expect(f.sent).toEqual([other]);
});

test('unknown, malformed or compound fragments cannot supply data or authorize a retry', () => {
  for (const value of [other, '', id.toUpperCase(), `${id}&name=attacker`, `${id}&retry=${other}`, id.replace('-', '%2D')]) {
    const f = fixture(`#retry=${value}`);
    expect(f.nodes.has('retry-unavailable')).toBe(true);
    expect(f.nodes.has('retry-selected')).toBe(false);
    expect(f.activate(`retry-submit-${id}`)).toBe(false);
    expect(f.sent).toEqual([]);
  }
});

test('losing the saved record, project or write access invalidates the last review and hides its pin', () => {
  for (const invalidate of [
    (view: DeskView) => { delete view.registry; },
    (view: DeskView) => { view.registry!.retries = []; },
    (view: DeskView) => { view.organizations[0]!.projects = []; },
    (view: DeskView) => { view.organizations[0]!.role = 'viewer'; },
    (view: DeskView) => { view.registry!.retries!.push({ ...fork, name: 'ambiguous' }); },
    (view: DeskView) => { view.registry!.retries![0]!.parent.digest = 'bad'; },
  ]) {
    const f = fixture(`#retry=${id}`);
    invalidate(f.view);
    f.redraw();
    expect(f.nodes.has('retry-parent-digest')).toBe(false);
    expect(f.activate(`retry-submit-${id}`)).toBe(false);
    expect(f.sent).toEqual([]);
    f.activate('retry-cancel');
    expect(f.nodes.has('retry')).toBe(false);
  }
});
