import { h, type UiNode } from '@loop-kit/ui';
import type { DeskView, PrivateRelease, RegistryCommand, RegistryIntent, ReleaseLabel, ReleasePin } from './contracts';

type Upload = ReleaseLabel & { action: 'upload'; file: File; world: string; parent?: ReleasePin };
export type RegistryRequest = {
  action: 'registry'; orgId: string; projectId: string; version: number; command: RegistryCommand | Upload | { action: 'retry'; id: string };
};
type Review = Extract<RegistryCommand, { action: 'approve' }>;
type Button = (key: string, caption: string, activate: () => void, label?: string) => UiNode;
type Page = (key: string, kind: string, items: PrivateRelease[], size: number,
  row: (release: PrivateRelease, index: number) => UiNode) => UiNode;

const label = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const world = /^[A-Za-z0-9:/_.@-]{1,128}$/;
const maxBytes = 512 * 1024;
const pin = ({ releaseId, digest }: ReleasePin): ReleasePin => ({ releaseId, digest });
const text = (key: string, text: string) => h('text', { key, text });
const title = (release: ReleaseLabel) => `${release.name}@${release.version}`;

// Only the host reads the file. Neither bytes nor the File belong in a portable UI frame.
export async function registryBody({ orgId, projectId, version, command }: RegistryRequest) {
  const target = { orgId, projectId, version };
  if (command.action !== 'upload') return { ...target, command };
  const { file, name, version: releaseVersion, world, parent } = command;
  if (!file.size || file.size > maxBytes) throw Error('Invalid file size');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const digest = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return { ...target, command: { action: 'publish', name, version: releaseVersion, world, ...(parent && { parent }),
    digest, wasmBase64: btoa(binary) } satisfies RegistryCommand };
}

// Re-selecting the same file and release after an interruption resumes only
// after checking the server's prefix. Never automatically retry a commit.
export async function transferRelease(body: Awaited<ReturnType<typeof registryBody>>, send: (payload: unknown) => Promise<Response>) {
  const { command, ...target } = body;
  if (command.action !== 'publish') throw Error('Expected a release');
  const { wasmBase64, ...intent } = command;
  const post = (action: string, chunk?: { offset: number; base64: string }) =>
    send({ ...target, command: { action, intent, ...chunk } });
  const binary = atob(wasmBase64);
  const probe = await post('stage');
  if (!probe.ok) return probe;
  const prefix = await probe.json();
  let offset = prefix.offset;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > maxBytes) throw Error('Invalid upload position');
  if (offset) {
    const bytes = Uint8Array.from(binary.slice(0, offset), c => c.charCodeAt(0));
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    if (offset > binary.length || prefix.digest !== Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')) {
      const reset = await post('discard');
      if (!reset.ok) return reset;
      offset = 0;
    }
  }
  while (offset < binary.length) {
    const block = binary.slice(offset, offset + 64 * 1024);
    const reply = await post('stage', { offset, base64: btoa(block) });
    if (!reply.ok) return reply;
    offset += block.length;
    if ((await reply.json()).offset !== offset) throw Error('Upload changed');
  }
  return post('commit');
}

const validDigest = (value: string) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const validPin = (value: ReleasePin) => typeof value?.releaseId === 'string' && /^[a-f0-9]{32}$/.test(value.releaseId) && validDigest(value.digest);
const validMetadata = (value: ReleaseLabel & { world: string; parent?: ReleasePin }) =>
  typeof value.name === 'string' && label.test(value.name) && typeof value.version === 'string' && label.test(value.version) &&
  typeof value.world === 'string' && world.test(value.world) && (value.parent === undefined || validPin(value.parent));
const validRelease = (value: PrivateRelease) => validPin(value) && validMetadata(value) &&
  Array.isArray(value.capabilities) && value.capabilities.every(c => typeof c === 'string');

// Never echo unreviewed fields or infer an action from an unfamiliar intent.
export function reviewedIntent(value: RegistryIntent): RegistryIntent {
  if (value.action === 'fetch' && validPin(value) && Object.keys(value).length === 3) return { action: 'fetch', ...pin(value) };
  if (value.action === 'publish' && validDigest(value.digest) && validMetadata(value) &&
      Object.keys(value).length === (value.parent ? 6 : 5) && (!value.parent || Object.keys(value.parent).length === 2)) {
    const { name, version, world, digest, parent } = value;
    return { action: 'publish', name, version, world, digest, ...(parent && { parent: pin(parent) }) };
  }
  throw Error('Invalid Registry intent');
}

export function createRegistry(root: HTMLElement, redraw: () => void, submit: (request: RegistryRequest) => void) {
  let releases: PrivateRelease[] = [];
  let listed = false;
  let mode: 'publish' | 'fork' | 'update' | 'withdraw' | undefined;
  let source: PrivateRelease | undefined;
  let review: Review | undefined;
  let picker: HTMLInputElement | undefined;
  let status = '';
  let returnKey = '';
  const drafts = new Map<string, string>();
  const find = (key: string) => root.querySelector<HTMLElement>(`[data-loop-key="${key}"]`);
  function close() {
    mode = source = review = picker = undefined;
    drafts.clear();
    status = '';
  }
  function reset() {
    close();
    releases = [];
    listed = false;
  }
  function reconcile(previous: DeskView, next: DeskView) {
    const binding = next.registry;
    const org = (view: DeskView) => view.organizations.find(o => o.id === binding?.orgId);
    if (!binding || binding.orgId !== previous.registry?.orgId || binding.projectId !== previous.registry.projectId ||
        org(previous)?.version !== org(next)?.version || !org(next)?.projects.some(p => p.id === binding.projectId)) reset();
  }
  function decorate(disabled: boolean) {
    const slot = find('registry-file-slot');
    if (slot) {
      // Keep the same native picker through a session recheck when the OS file dialog returns focus.
      if (!picker) {
        picker = root.ownerDocument.createElement('input');
        picker.type = 'file';
        picker.accept = '.wasm,application/wasm';
        picker.dataset.loopKey = 'registry-file';
        picker.setAttribute('aria-label', 'Wasm file');
        picker.addEventListener('change', event => event.stopPropagation());
      }
      picker.disabled = disabled;
      if (picker.parentElement !== slot) slot.append(picker);
    }
    const message = find('registry-status');
    if (message) {
      message.setAttribute('role', 'status');
      message.tabIndex = -1;
    }
  }
  function complete({ command }: RegistryRequest, data: { releases?: PrivateRelease[]; release?: PrivateRelease; intent?: RegistryIntent }) {
    if (command.action === 'preview') {
      if (!data.intent) throw Error('Missing Registry intent');
      review = { action: 'approve', userCode: command.userCode, intent: reviewedIntent(data.intent) };
      drafts.delete('registry-code');
      returnKey = 'registry-code';
      status = 'Compare the action and every pin with your terminal before approving.';
      return;
    }
    close();
    if (command.action === 'list') {
      if (!Array.isArray(data.releases) || !data.releases.every(validRelease)) throw Error('Invalid releases');
      releases = data.releases;
      listed = true;
      status = releases.length ? `${releases.length} private release${releases.length === 1 ? '' : 's'}.` : 'No private releases yet.';
    } else if (command.action === 'approve') {
      status = `CLI ${command.intent.action} approved. Check your terminal for the result, then refresh releases.`;
    } else if (command.action === 'withdraw') {
      releases = releases.filter(r => r.releaseId !== command.releaseId);
      status = 'Release withdrawn.';
    } else {
      if (!data.release || !validRelease(data.release)) throw Error('Invalid release');
      releases = [data.release, ...releases.filter(r => r.releaseId !== data.release!.releaseId)];
      status = `${command.action === 'fork' || command.action === 'retry' ? 'Forked' : 'Published'} ${title(data.release)}.`;
    }
  }
  function fail({ command }: RegistryRequest, code: number) {
    const cli = command.action === 'preview' || command.action === 'approve';
    if (cli || command.action === 'withdraw' || (command.action === 'fork' && code === 503)) close();
    status = cli && code === 409 ? 'Code expired or already used. Start a new request in your terminal.'
      : command.action === 'retry' && code === 409 ? 'Retry unavailable or version already taken. Refresh and compare pins.'
      : command.action === 'fork' && code === 503 ? 'Fork unconfirmed. Compare release pins before reviewing a saved retry, if available.'
      : command.action === 'fork' && !code ? 'Fork unconfirmed. Refresh the desk and compare releases before trying again.'
      : command.action === 'upload' && code === 409 ? 'Upload conflict or staging limit reached. Refresh releases and compare pins before retrying.'
      : code === 409 ? 'That version already exists. Choose another version or refresh the release list.'
      : code === 400 ? cli ? 'Invalid or expired code. Check your terminal and review a new code.'
        : 'Invalid release. Check the labels, WIT world and Wasm file, then try again.'
      : cli ? 'Could not confirm the CLI request. Check your terminal before reviewing another code.'
      : 'Registry unavailable. Check your connection and refresh releases before retrying.';
  }
  function render(view: DeskView, org: DeskView['organizations'][number], projectId: string, disabled: boolean, button: Button, page: Page) {
    if (view.registry?.orgId !== org.id || view.registry.projectId !== projectId) return;
    const write = org.role === 'editor' || org.role === 'owner';
    function send(command: RegistryRequest['command']) {
      status = command.action === 'list' ? 'Loading releases…' : command.action === 'preview' ? 'Checking code…' : 'Sending request…';
      submit({ action: 'registry', orgId: org.id, projectId, version: org.version, command });
    }
    function field(key: string, label: string) {
      return h('column', { key: `${key}-form` }, text(`${key}-label`, label),
        h('input', { key, label, disabled, value: drafts.get(key) ?? '' }));
    }
    function open(next: typeof mode, key: string, release?: PrivateRelease) {
      close();
      mode = next;
      returnKey = key;
      source = release;
      if (next === 'update' && release) {
        drafts.set('registry-name-input', release.name);
        drafts.set('registry-world-input', release.world);
      }
      redraw();
      find(next === 'withdraw' ? 'registry-cancel' : next === 'update' ? 'registry-version-input' : 'registry-name-input')?.focus();
    }
    const cancel = () => button('registry-cancel', 'Cancel', () => { close(); redraw(); find(returnKey)?.focus(); });
    function pins(key: string, value: ReleasePin, kind = 'Release') {
      return [text(`${key}-id`, `${kind} ID: ${value.releaseId}`), text(`${key}-digest`, `${kind} SHA-256: ${value.digest}`)];
    }
    function releaseRow(release: PrivateRelease, index: number) {
      const key = `registry-${index}`;
      const action = (kind: 'fork' | 'update' | 'withdraw', caption: string) =>
        button(`${key}-${kind}`, caption, () => open(kind, `${key}-${kind}`, release), `${caption} ${title(release)}`);
      return h('column', { key: `${key}-release` }, text(`${key}-value`, title(release)), text(`${key}-world`, `WIT world: ${release.world}`),
        pins(key, release), release.parent && pins(`${key}-parent`, release.parent, 'Parent'),
        !!release.capabilities.length && text(`${key}-hint`, `${release.capabilities.length} requested capabilities. Updates require a grant-free release.`),
        write && h('row', { key: `${key}-actions` }, action('fork', 'Fork'), !release.capabilities.length && action('update', 'Update'),
          org.role === 'owner' && action('withdraw', 'Withdraw')));
    }
    function save() {
      const name = drafts.get('registry-name-input') ?? '';
      const version = drafts.get('registry-version-input') ?? '';
      const wit = drafts.get('registry-world-input') ?? '';
      const file = picker?.files?.[0];
      function invalid(key: string, message: string) { status = message; redraw(); find(key)?.focus(); }
      if (!label.test(name) || !label.test(version)) return invalid(!label.test(name) ? 'registry-name-input' : 'registry-version-input',
        'Start each label with a letter or digit. Use up to 64 letters, digits, dots, underscores or hyphens.');
      if (mode === 'fork' && source) return send({ action: 'fork', name, version, parent: pin(source) });
      if (!world.test(wit)) return invalid('registry-world-input', 'Use a WIT world of 1–128 letters, digits or : / _ . @ - characters.');
      if (!file?.size || file.size > maxBytes) return invalid('registry-file', 'Choose a nonempty Wasm file up to 512 KiB.');
      send({ action: 'upload', name, version, world: wit, file, ...(source && { parent: pin(source) }) });
    }
    function editor() {
      const fork = mode === 'fork';
      const withdraw = mode === 'withdraw';
      const caption = withdraw ? 'Confirm withdrawal' : fork ? 'Create fork' : source ? 'Publish update' : 'Publish';
      return h('column', { key: 'registry-editor' },
        source && text('registry-source', `${withdraw ? 'Withdraw' : fork ? 'Fork' : 'Update'} ${title(source)}${withdraw ? '?' : ''}`),
        source && pins('registry-source', source, withdraw ? 'Release' : 'Parent'),
        text('registry-editor-hint', withdraw ? 'This removes the release from the private Registry.'
          : fork ? 'Reuse the parent’s Wasm and WIT world under a new name and version.'
          : 'Choose a Wasm file up to 512 KiB. This publishes a private release with no grants.'),
        !withdraw && h('row', { key: 'registry-labels' }, field('registry-name-input', 'Release name'), field('registry-version-input', 'Version')),
        !withdraw && !fork && [field('registry-world-input', 'WIT world'), h('column', { key: 'registry-file-slot' })],
        h('row', { key: 'registry-editor-controls' }, cancel(),
          withdraw && source ? button('registry-confirm', caption, () => send({ action: 'withdraw', ...pin(source!) }))
            : button('registry-submit', caption, save)));
    }
    function cli() {
      const request = review;
      if (!request) return h('column', { key: 'registry-cli' }, text('registry-cli-hint', 'Only enter a Registry code from your own terminal.'),
        h('row', { key: 'registry-cli-controls' }, field('registry-code', 'Registry CLI code'),
          button('registry-preview', 'Review request', () => {
            const userCode = drafts.get('registry-code')?.trim().toUpperCase();
            if (userCode && /^[0-9A-F]{12}$/.test(userCode)) return send({ action: 'preview', userCode });
            status = 'Enter the 12-character Registry code from your terminal.';
            redraw();
            find('registry-code')?.focus();
          })));
      const intent = request.intent;
      return h('column', { key: 'registry-review' }, intent.action === 'fetch'
        ? [text('registry-action', 'Fetch this private release to the CLI'), ...pins('registry-fetch', intent)]
        : [text('registry-action', `Publish ${title(intent)} privately with no grants`), text('registry-world', `WIT world: ${intent.world}`),
            text('registry-publish-digest', `SHA-256: ${intent.digest}`), ...(intent.parent ? pins('registry-parent', intent.parent, 'Parent') : [])],
        h('row', { key: 'registry-review-controls' }, cancel(), button('registry-approve', `Approve ${intent.action}`, () => send(request))));
    }
    return h('column', { key: 'registry' }, text('registry-title', 'Private Registry'),
      text('registry-status', status),
      write && mode ? editor() : [!review && h('row', { key: 'registry-tools' },
        button('registry-list', listed ? 'Refresh releases' : 'List releases', () => send({ action: 'list' })),
        write && button('registry-new', 'Publish release', () => open('publish', 'registry-new'))),
        write && cli(), !review && !!releases.length && page('registry-releases', 'releases', releases, 3, releaseRow)]);
  }
  return { render, reset, reconcile, decorate, complete, fail,
    remember(key: string, value: string) { drafts.set(key, value); },
    focus() { find(review ? 'registry-cancel' : 'registry-status')?.focus(); },
  };
}
