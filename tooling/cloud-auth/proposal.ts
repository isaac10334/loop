import { createHmac, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  createChangeRequest, createSourceSnapshot, submitChangeRequest, verifySourceSnapshot,
  type GitHubChangePort, type GitProjection, type SourceSnapshot,
} from '@loop-kit/workspace';
import type { Receipt } from './proposal-local';

type Binding = GitProjection & { project: string; installation: number; repositoryId: number };
type Delivery = { id: string; body: Buffer; signature: string };
export type Pull = {
  number: number; head: string; base: string; state: 'draft' | 'rejected' | 'merged';
  mergeCommit?: string;
};

/** One host-selected project, installation and branch. The fixture offers a
 * synchronous read of current upstream truth. The submit port must enforce the
 * same grant and base at each effect and reconcile by immutable request ID. */
interface App {
  binding: Binding;
  port: GitHubChangePort;
  authorized(): boolean;
  tip(): string;
  read(commit: string): { parent: string | null; files: Record<string, string> };
  pull(url: string): Pull;
}

/** One proposal against a complete mapped text snapshot. Only the upstream
 * owner can decide it. No network, merge operation or credential in the receipt. */
export async function proposal(app: App, secret: Buffer, project: string, next: SourceSnapshot) {
  const { project: selected, installation, repositoryId, ...projection } = structuredClone(app.binding);
  secret = Buffer.from(secret);
  const { baseCommit, repository, files } = projection;
  function authorize() {
    if (!selected || project !== selected || !app.authorized()) throw Error('Proposal denied');
  }
  authorize();
  next = structuredClone(next);
  const original = app.read(baseCommit).files;
  const mapped = Object.entries(files).filter(([, path]) => Object.hasOwn(original, path));
  const base = await createSourceSnapshot(Object.fromEntries(mapped.map(([src, path]) => [src, original[path]!])));
  next = await verifySourceSnapshot(next);
  const request = await createChangeRequest(base, next, projection);
  const expected = new Map(Object.entries(original));
  for (const change of request.changes) {
    if (change.content === null) expected.delete(change.path);
    else expected.set(change.path, change.content);
  }

  let draft: Pick<Pull, 'head' | 'number'> & { url: string } | undefined;
  let accepted: Receipt | undefined;
  let rejected = false;
  const seen = new Map<string, string>();
  function current() {
    return { state: accepted ? 'accepted' : rejected ? 'rejected' : 'pending',
      commit: accepted?.commit ?? baseCommit, receipt: structuredClone(accepted) };
  }
  function verifyCommit(commit: string) {
    const tree = app.read(commit);
    if (tree.parent !== baseCommit || !isDeepStrictEqual(tree.files, Object.fromEntries(expected))) {
      throw Error('Unexpected Git history');
    }
  }
  return {
    current,
    async submit() {
      authorize();
      if (draft) return draft.url;
      // The owner may have merged while the creation reply was missing.
      // Once the tip moves we can only recover an existing request.
      const found = app.tip() === baseCommit
        ? await submitChangeRequest(request, app.port)
        : await app.port.findRequest(repository, request.id, request);
      if (!found) throw Error('Stale base');
      const { url } = found;
      authorize();
      const { head, number, base } = app.pull(url);
      if (base !== baseCommit) throw Error('Wrong pull base');
      verifyCommit(head);
      if (draft && !isDeepStrictEqual(draft, { url, head, number })) throw Error('Conflicting draft');
      draft = { url, head, number };
      return url;
    },
    reconcile({ id, body, signature }: Delivery) {
      authorize();
      if (!draft || !/^[a-f0-9-]{36}$/i.test(id) || !/^sha256=[a-f0-9]{64}$/.test(signature) ||
          !timingSafeEqual(createHmac('sha256', secret).update(body).digest(), Buffer.from(signature.slice(7), 'hex'))) {
        throw Error('Invalid delivery');
      }
      const event = JSON.parse(body.toString());
      if (event?.installation?.id !== installation || event.repository?.id !== repositoryId ||
          event.repository.full_name !== repository || event.pull_request?.number !== draft.number) {
        throw Error('Wrong upstream');
      }
      if (seen.has(id)) {
        if (seen.get(id) !== signature) throw Error('Delivery conflict');
        return current();
      }
      // Signed payloads can be stale. Only a fresh observation can decide.
      const pull = app.pull(draft.url);
      if (pull.number !== draft.number || pull.head !== draft.head || pull.base !== baseCommit) throw Error('Changed pull');
      if (!accepted && !rejected) {
        if (pull.state === 'merged') {
          const commit = pull.mergeCommit;
          if (!commit || app.tip() !== commit) throw Error('Changed upstream tip');
          verifyCommit(commit);
          accepted = { project, installation, request, base, next, commit, delivery: id };
        } else {
          if (app.tip() !== baseCommit) throw Error('Changed upstream tip');
          rejected = pull.state === 'rejected';
        }
      }
      seen.set(id, signature);
      return current();
    },
  };
}
