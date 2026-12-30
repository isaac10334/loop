import { expect, test } from 'bun:test';
import { validateDomFrame } from '@loop-kit/host-browser';
import { h, type UiNode } from '@loop-kit/ui';
import type { DeskView, PrivateRelease, RegistryIntent, Role } from './contracts';
import { createDesk, type DeskAction } from './desk-ui';
import { registryBody, reviewedIntent, transferRelease } from './registry-ui';

const binding = { orgId: 'org', projectId: 'project' };
const pin = { releaseId: 'a'.repeat(32), digest: 'b'.repeat(64) };
const release: PrivateRelease = { ...pin, name: 'counter', version: '1.0', world: 'demo:pkg/main@1', capabilities: [] };
const code = '012345ABCDEF';

// Drive the desk's real action map and validate every portable frame. Stub only native focus and file selection.
function fixture(role: Role = 'owner') {
  const view: DeskView = { principal: 'person', tenant: 'tenant', expiresAt: Date.now() + 60_000, context: 'context',
    registry: binding, pairing: binding, organizations: [{ id: binding.orgId, name: 'Studio', role, version: 7, members: [],
      projects: [{ id: 'other', name: 'Other' }, { id: binding.projectId, name: 'Bound' }] }] };
  const sent: DeskAction[] = [];
  const nodes = new Map<string, UiNode>();
  let picker: { files: File[] } | undefined;
  const stub = { focus() {}, setAttribute() {}, append() {} };
  const root = {
    ownerDocument: { createElement() {
      const input = { files: [] as File[], dataset: {}, setAttribute() {}, addEventListener() {} };
      picker = input;
      return input;
    } },
    querySelector(selector: string) { return nodes.has(selector.split('"')[1]!) ? stub : null; },
  } as unknown as HTMLElement;
  const desk = createDesk(root, render, command => sent.push(command));
  function render() {
    nodes.clear();
    const frame = h('column', { key: 'card' }, h('column', { key: 'content' }, desk.render(view, false)));
    validateDomFrame({ revision: 0, root: frame });
    (function visit(node: UiNode) { nodes.set(node.key, node); node.children?.forEach(visit); })(frame);
    desk.registry.decorate(false);
  }
  function request() {
    const last = sent.at(-1);
    if (last?.action !== 'registry') throw Error('Expected a Registry submission');
    return last;
  }
  function complete(data: Parameters<typeof desk.registry.complete>[1]) { desk.registry.complete(request(), data); render(); }
  function input(key: string, value: string) { desk.remember({ dataset: { loopKey: key }, value } as unknown as HTMLInputElement); }
  function select(bytes: number) { picker!.files = [new File([new Uint8Array(bytes)], 'sample.wasm')]; }
  function list(releases = [release]) { desk.activate('registry-list'); complete({ releases }); }
  render();
  return { desk, view, sent, nodes, render, click: desk.activate, input, select, list, request, complete };
}

test('only the bound project shows Registry; viewer can list and refresh but not approve or mutate', async () => {
  const f = fixture('viewer');
  expect(f.nodes.get('org-org-0-entry')?.children?.some(n => n.key === 'registry')).toBe(false);
  expect(f.nodes.get('org-org-1-entry')?.children?.map(n => n.key)).toContain('registry');
  f.list();
  expect(await registryBody(f.request())).toEqual({ ...binding, version: 7, command: { action: 'list' } });
  expect(f.nodes.get('registry-list')?.text).toBe('Refresh releases');
  expect(f.nodes.get('registry-0-digest')?.text).toContain(pin.digest);
  for (const key of ['registry-new', 'registry-code', 'registry-preview', 'registry-0-fork', 'registry-0-update', 'registry-0-withdraw']) {
    expect(f.nodes.has(key)).toBe(false);
    f.click(key);
  }
  expect(f.sent).toHaveLength(1);
  delete f.view.registry;
  f.render();
  expect(f.nodes.has('registry')).toBe(false);
  expect(f.nodes.has('pair-code')).toBe(true);
});

test('paging bounds the frame and losing the binding discards selections and private data', () => {
  const f = fixture();
  f.list(Array.from({ length: 12 }, (_, index) => ({ ...release, version: String(index), releaseId: index.toString(16).padStart(32, '0') })));
  expect(f.nodes.has('registry-3-release')).toBe(false);
  f.click('registry-releases-next');
  expect(f.nodes.has('registry-3-release')).toBe(true);
  f.click('registry-3-update');
  f.select(10);
  f.desk.reconcile(f.view, { ...f.view, registry: undefined });
  f.render();
  expect(f.nodes.has('registry-editor')).toBe(false);
  expect(f.nodes.has('registry-releases')).toBe(false);
  f.click('registry-submit');
  expect(f.sent).toHaveLength(1);
});

test('editor forks an exact release; only grant-free releases can be updated with a new upload', async () => {
  const f = fixture('editor');
  f.list([release, { ...release, releaseId: 'c'.repeat(32), capabilities: ['clock'] }]);
  expect(f.nodes.has('registry-0-withdraw')).toBe(false);
  expect(f.nodes.has('registry-1-update')).toBe(false);
  f.click('registry-0-fork');
  f.input('registry-name-input', 'my-fork');
  f.input('registry-version-input', '2.0');
  f.click('registry-submit');
  expect(f.request().command).toEqual({ action: 'fork', name: 'my-fork', version: '2.0', parent: pin });
  f.complete({ release: { ...release, name: 'my-fork', version: '2.0', releaseId: 'd'.repeat(32), parent: pin } });
  expect(f.nodes.get('registry-0-parent-id')?.text).toContain(pin.releaseId);
  f.click('registry-1-update');
  f.input('registry-version-input', '2');
  f.select(8);
  f.render();
  f.click('registry-submit');
  const { command } = await registryBody(f.request());
  expect(command).toEqual({ action: 'publish', name: release.name, version: '2', world: release.world, parent: pin,
    wasmBase64: 'AAAAAAAAAAA=', digest: new Bun.CryptoHasher('sha256').update(new Uint8Array(8)).digest('hex') });
});

test('an unconfirmed transport failure preserves fork labels and does not promise a saved retry', () => {
  const f = fixture();
  f.list();
  f.click('registry-0-fork');
  f.input('registry-name-input', 'my-fork');
  f.input('registry-version-input', '2.0');
  f.click('registry-submit');
  f.desk.registry.fail(f.request(), 0);
  f.render();
  expect(f.nodes.get('registry-name-input')?.value).toBe('my-fork');
  expect(f.nodes.get('registry-status')?.text).toContain('Refresh the desk');
  f.desk.registry.fail(f.request(), 503);
  f.render();
  expect(f.nodes.has('registry-name-input')).toBe(false);
  expect(f.nodes.has('registry-list')).toBe(true);
});

test('publish bounds labels, world and file before submit; retry preserves drafts and does not grant capabilities', async () => {
  const f = fixture();
  f.click('registry-new');
  f.input('registry-name-input', '-bad');
  f.input('registry-version-input', '1');
  f.input('registry-world-input', 'bad world');
  f.click('registry-submit');
  expect(f.nodes.get('registry-status')?.text).toContain('label');
  f.input('registry-name-input', 'x'.repeat(64));
  f.click('registry-submit');
  expect(f.nodes.get('registry-status')?.text).toContain('WIT');
  f.input('registry-world-input', 'a'.repeat(128));
  for (const size of [0, 524289]) { f.select(size); f.click('registry-submit'); }
  expect(f.sent).toHaveLength(0);
  f.select(524288);
  f.click('registry-submit');
  const { command } = await registryBody(f.request());
  expect(command.action).toBe('publish');
  expect(command).not.toHaveProperty('capabilities');
  expect(command).not.toHaveProperty('parent');
  const chunks: number[] = [];
  let discarded = false;
  const reply = await transferRelease(await registryBody(f.request()), async value => {
    const { command } = value as { command: { action: string; offset?: number; base64: string } };
    if (command.action === 'discard') discarded = true;
    if (command.offset !== undefined) {
      expect(discarded).toBe(true);
      expect(atob(command.base64)).toHaveLength(65536);
      chunks.push(command.offset);
      return Response.json({ offset: command.offset + 65536 });
    }
    if (command.action === 'commit') return Response.json({ release });
    return Response.json({ offset: 1, digest: 'wrong' });
  });
  expect(await reply.json()).toEqual({ release });
  expect(chunks).toEqual(Array.from({ length: 8 }, (_, i) => i * 65536));
  for (const status of [409, 400, 503]) {
    f.desk.registry.fail(f.request(), status);
    f.render();
    expect(f.nodes.get('registry-status')?.text).toBeTruthy();
    expect(f.nodes.get('registry-name-input')?.value).toBe('x'.repeat(64));
  }
  f.input('registry-version-input', '2');
  f.click('registry-submit');
  expect(f.request().command).toMatchObject({ action: 'upload', version: '2' });
});

test('owner must confirm withdrawal; a same-digest sibling remains, and stale action keys cannot submit', () => {
  const f = fixture();
  const sibling = { ...release, releaseId: 'e'.repeat(32), version: '1.1' };
  f.list([release, sibling]);
  f.click('registry-0-withdraw');
  expect(f.nodes.get('registry-source-id')?.text).toContain(pin.releaseId);
  f.click('registry-cancel');
  f.click('registry-confirm');
  expect(f.sent).toHaveLength(1);
  f.click('registry-0-withdraw');
  f.click('registry-confirm');
  expect(f.request().command).toEqual({ action: 'withdraw', ...pin });
  f.complete({});
  expect(f.nodes.get('registry-0-id')?.text).toContain(sibling.releaseId);
  expect(f.nodes.has('registry-1-id')).toBe(false);
});

for (const intent of [{ action: 'fetch', ...pin },
  { action: 'publish', name: 'hello', version: '1', world: 'example', digest: 'd'.repeat(64), parent: pin }] satisfies RegistryIntent[]) {
  test(`CLI ${intent.action} review shows exact pin, cannot mix with GitHub, expires on desk change`, () => {
    const f = fixture('editor');
    f.input('pair-code', 'ABCDEF012345');
    f.input('registry-code', code.toLowerCase());
    f.click('registry-preview');
    expect(f.request().command).toEqual({ action: 'preview', userCode: code });
    f.complete({ intent });
    expect(f.nodes.get('pair-code')?.value).toBe('ABCDEF012345');
    const review = JSON.stringify(f.nodes.get('registry-review'));
    for (const value of [intent.digest, pin.digest, pin.releaseId, `Approve ${intent.action}`]) expect(review).toContain(value);
    f.click('registry-approve');
    expect(f.request().command).toEqual({ action: 'approve', userCode: code, intent });
    f.desk.reconcile(f.view, { ...f.view, organizations: f.view.organizations.map(o => ({ ...o, version: 8 })) });
    f.render();
    f.click('registry-approve');
    expect(f.sent).toHaveLength(2);
    expect(f.nodes.get('registry-code')?.value).toBe('');
    const unreviewed = { ...intent, extra: true };
    expect(() => reviewedIntent(unreviewed)).toThrow();
    expect(() => reviewedIntent({ ...intent, digest: 'short' })).toThrow();
  });
}
