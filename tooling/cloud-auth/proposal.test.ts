import { afterAll, expect, test } from 'bun:test';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createSourceSnapshot, type GitHubChangePort } from '@loop-kit/workspace';
import { gitFixture } from './proposal-git-fixture';
import { exportReceipt, localMirror } from './proposal-local';
import { proposal, type Pull } from './proposal';

const git = gitFixture({ 'src/a': 'before', old: 'remove', README: 'keep' });
afterAll(() => git.close());
const original = git.read(git.base).files;
const binding = { project: 'project-a', installation: 12, repositoryId: 23, repository: 'example/project',
  baseCommit: git.base, files: { a: 'src/a', old: 'old', added: 'src/added' } };
const next = await createSourceSnapshot({ a: 'after', added: 'λ' });
const secret = randomBytes(32);
const url = 'https://github.com/example/project/pull/1';

// Disposable installation. Only the fixture owner can change main or decide a PR.
function fixture() {
  const upstream = { active: true, main: git.base, loseReply: false, creates: 0 };
  let draft: (Pull & { id: string }) | undefined;
  function check(repository: string, base: string) {
    if (!upstream.active || repository !== binding.repository || base !== git.base) throw Error('Denied');
  }
  const port: GitHubChangePort = {
    async readFile(repository, base, path) {
      check(repository, base);
      return Object.hasOwn(original, path) ? original[path]! : null;
    },
    async findRequest(repository, id, request) {
      check(repository, request.projection.baseCommit);
      if (draft?.id === id) return { url };
    },
    async createRequest(request, branch) {
      check(request.projection.repository, request.projection.baseCommit);
      if (draft?.id === request.id) return { url };
      if (draft || upstream.main !== git.base || branch !== `codex/loop-${request.id.slice(7, 31)}`) throw Error('Conflict');
      const tree = new Map(Object.entries(original));
      for (const { path, content } of request.changes) {
        if (content === null) tree.delete(path);
        else tree.set(path, content);
      }
      const head = git.commit(git.base, Object.fromEntries(tree));
      draft = { number: 1, base: git.base, id: request.id, state: 'draft', head };
      upstream.creates++;
      if (upstream.loseReply) throw Error('Lost draft reply');
      return { url };
    },
  };
  const app = { binding, port, authorized: () => upstream.active, tip: () => upstream.main, read: git.read,
    pull(link: string) {
      if (!draft || link !== url || !upstream.active) throw Error('Unknown pull');
      return { ...draft };
    } };
  return { upstream, open: (project = binding.project) => proposal(app, secret, project, next),
    pull: () => draft!, merge(commit = draft!.head) {
      upstream.main = commit;
      Object.assign(draft!, { state: 'merged', mergeCommit: commit });
    } };
}

function delivery(action: string, repositoryId = binding.repositoryId, installation = binding.installation) {
  const body = Buffer.from(JSON.stringify({ action, installation: { id: installation },
    repository: { id: repositoryId, full_name: binding.repository }, pull_request: { number: 1 } }));
  return { id: randomUUID(), body, signature: 'sha256=' + createHmac('sha256', secret).update(body).digest('hex') };
}

test('recover a lost draft reply, confirm once and restore independently without Git access', async () => {
  const f = fixture(), first = await f.open();
  f.upstream.loseReply = true;
  await expect(first.submit()).rejects.toThrow('Lost draft reply');
  const p = await f.open();
  expect(await Promise.all([p.submit(), p.submit()])).toEqual([url, url]);
  expect(f.upstream.creates).toBe(1);
  expect(f.pull().state).toBe('draft');
  expect(f.upstream.main).toBe(git.base);
  const early = delivery('closed');
  expect(p.reconcile(early).state).toBe('pending');
  const delayed = delivery('opened');
  f.merge();
  expect(p.reconcile(early).commit).toBe(git.base);
  const result = p.reconcile(delayed);
  expect(result.state).toBe('accepted');
  expect(result.commit).toBe(f.pull().head);
  expect(p.reconcile(delayed)).toEqual(result);
  expect(p.reconcile(delivery('closed'))).toEqual(result);
  expect(() => p.reconcile({ ...early, id: delayed.id })).toThrow('Delivery conflict');

  const { bytes, digest } = await exportReceipt(result.receipt!);
  f.upstream.active = false;
  const base = await createSourceSnapshot({ a: 'before', old: 'remove' });
  const mirror = localMirror(binding.project, git.base, base);
  await expect(mirror.import(bytes + ' ', digest)).rejects.toThrow('Unconfirmed');
  await expect(localMirror('other', git.base, base).import(bytes, digest)).rejects.toThrow('origin');
  await expect(localMirror(binding.project, git.base, next).import(bytes, digest)).rejects.toThrow('base conflict');
  expect(mirror.current().commit).toBe(git.base);
  await Promise.all([mirror.import(bytes, digest), mirror.import(bytes, digest)]);
  expect(mirror.current()).toEqual({ commit: result.commit, source: next, origin: result.receipt });
  expect(f.upstream.creates).toBe(1);
}, 30000);

test('a merge before retry permits only lookup of the lost draft', async () => {
  const f = fixture(), first = await f.open();
  f.upstream.loseReply = true;
  await expect(first.submit()).rejects.toThrow('Lost draft reply');
  f.merge();
  const recovered = await f.open();
  expect(await recovered.submit()).toBe(url);
  expect(recovered.reconcile(delivery('closed')).commit).toBe(f.pull().head);
  expect(f.upstream.creates).toBe(1);
}, 30000);

test('reject unbound, forged and revoked input before any advance', async () => {
  const f = fixture();
  await expect(f.open('other')).rejects.toThrow('denied');
  const p = await f.open();
  f.upstream.main = 'a'.repeat(40);
  await expect(p.submit()).rejects.toThrow('Stale base');
  expect(f.upstream.creates).toBe(0);
  f.upstream.main = git.base;
  await p.submit();
  f.merge();
  const signed = delivery('closed');
  expect(() => p.reconcile({ ...signed, body: Buffer.concat([signed.body, Buffer.from(' ')]) })).toThrow('Invalid');
  expect(() => p.reconcile(delivery('closed', 99))).toThrow('Wrong upstream');
  expect(() => p.reconcile(delivery('closed', 23, 99))).toThrow('Wrong upstream');
  f.upstream.active = false;
  expect(() => p.reconcile(signed)).toThrow('denied');
  await expect(p.submit()).rejects.toThrow('denied');
  expect(p.current().commit).toBe(git.base);
  expect(f.upstream.creates).toBe(1);
}, 30000);

test('changed PR, moved ref, unrelated tree change and rewritten ancestry cannot select a head', async () => {
  const f = fixture(), p = await f.open();
  await p.submit();
  const head = f.pull().head;
  const event = delivery('closed');
  f.merge();
  f.pull().head = git.base;
  expect(() => p.reconcile(event)).toThrow('Changed pull');
  f.pull().head = head;
  f.upstream.main = git.base;
  expect(() => p.reconcile(event)).toThrow('tip');
  const { files } = git.read(head);
  f.merge(git.commit(git.base, { ...files, README: 'unexpected' }));
  expect(() => p.reconcile(event)).toThrow('history');
  f.merge(git.commit(head, files));
  expect(() => p.reconcile(event)).toThrow('history');
  expect(p.current().commit).toBe(git.base);
  f.merge();
  expect(p.reconcile(event).commit).toBe(head);
}, 30000);

test('a confirmed rejection keeps the base across delayed events', async () => {
  const f = fixture(), p = await f.open();
  await p.submit();
  f.pull().state = 'rejected';
  expect(p.reconcile(delivery('closed')).state).toBe('rejected');
  expect(p.reconcile(delivery('opened')).commit).toBe(git.base);
  expect(p.current().receipt).toBeUndefined();
}, 30000);
