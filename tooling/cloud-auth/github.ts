import { directOnly } from './direct-only';
import { createHash, createPrivateKey, sign } from 'node:crypto';

type Binding = { installationId: number; repositoryId: number; repo: string };
type File = { path: string; sha: string; content: string };
const maxFile = 256 * 1024;
const maxTotal = 2 * 1024 * 1024;

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid GitHub response');
}

function record(value: unknown) {
  requireValid(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function oid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

function safePath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 512 && path.split('/').every(part =>
    /^[a-zA-Z0-9_@.+() -]{1,255}$/.test(part) && !/[. ]$/.test(part) &&
    !/^(?:\.git|git~1|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

// Enforce the limit on the decoded stream, including chunked/compressed responses.
export async function readJson(response: Response, limit: number) {
  requireValid(response.body);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    requireValid(Number(response.headers.get('content-length')) <= limit);
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      requireValid(size <= limit);
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
}

export function validRepository({ installationId, repositoryId, repo }: Binding) {
  return [installationId, repositoryId].every(id => Number.isSafeInteger(id) && id > 0) &&
    typeof repo === 'string' && /^[a-z\d-]{1,39}\/[a-z\d_.-]{1,100}$/i.test(repo) && !/\/\.{1,2}$/.test(repo);
}

/** Server only. Import a complete pinned snapshot or fail closed, including on token cleanup failure.
 * The caller authorizes the binding; provider credentials and errors never leave this adapter. */
export function createGitHub({ appId, privateKey, request = fetch }: {
  appId: string; privateKey: string; request?: typeof fetch;
}) {
  directOnly();
  const key = createPrivateKey(privateKey);
  requireValid(key.asymmetricKeyType === 'rsa' && /^[1-9]\d*$/.test(appId));
  function jwt() {
    const now = Math.floor(Date.now() / 1000);
    const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url');
    const input = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iss: appId, iat: now - 60, exp: now + 540 })}`;
    return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
  }

  return async ({ installationId, repositoryId, repo }: Binding, revision: string) => {
    try {
      requireValid(validRepository({ installationId, repositoryId, repo }) && oid(revision));
      const root = `/repos/${repo}`;
      const deadline = AbortSignal.timeout(60_000);
      async function api(path: string, bearer: string, method = 'GET', body?: object, limit = 64 * 1024) {
        directOnly();
        const response = await request(`https://api.github.com${path}`, {
          method, redirect: 'error', signal: method === 'DELETE' ? AbortSignal.timeout(5000) : deadline,
          headers: {
            Authorization: `Bearer ${bearer}`, Accept: 'application/vnd.github+json', 'User-Agent': 'Loop-Cloud',
            'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });
        const status = method === 'POST' ? 201 : method === 'DELETE' ? 204 : 200;
        if (response.redirected || response.status !== status) {
          await response.body?.cancel();
          throw new Error('GitHub request denied');
        }
        return method === 'DELETE' ? record({}) : readJson(response, limit);
      }

      const app = jwt();
      const installation = await api(`${root}/installation`, app);
      requireValid(installation.id === installationId && installation.app_id === Number(appId) &&
        installation.repository_selection === 'selected' && installation.suspended_at === null);
      const grant = await api(`/app/installations/${installationId}/access_tokens`, app, 'POST', {
        repository_ids: [repositoryId], permissions: { contents: 'read' },
      });
      const token = grant.token;
      requireValid(typeof token === 'string' && /^[\x21-\x7e]+$/.test(token));
      try {
        const permissions = record(grant.permissions);
        requireValid(grant.repository_selection === 'selected' && permissions.contents === 'read' &&
          Object.entries(permissions).every(([name, level]) => ['contents', 'metadata'].includes(name) && level === 'read'));
        function checkRepo(repository: Record<string, unknown>) {
          requireValid(repository.id === repositoryId && typeof repository.full_name === 'string' &&
            repository.full_name.toLowerCase() === repo.toLowerCase() && !repository.disabled);
        }
        requireValid(Array.isArray(grant.repositories) && grant.repositories.length === 1);
        checkRepo(record(grant.repositories[0]));
        checkRepo(await api(root, token));
        const get = (path: string, limit?: number) => api(`${root}/git/${path}`, token, 'GET', undefined, limit);
        const commit = await get(`commits/${revision}`);
        const tree = record(commit.tree).sha;
        requireValid(commit.sha === revision && oid(tree));
        const listing = await get(`trees/${tree}?recursive=1`, 512 * 1024);
        requireValid(listing.sha === tree && listing.truncated === false && Array.isArray(listing.tree) && listing.tree.length <= 512);

        const paths = new Set<string>();
        const blobs: { path: string; sha: string; size: number }[] = [];
        let total = 0;
        for (const entry of listing.tree) {
          const { path, mode, type, sha, size } = record(entry);
          requireValid(safePath(path) && !paths.has(path.toLowerCase()) && oid(sha));
          paths.add(path.toLowerCase());
          if (type === 'tree' && mode === '040000') continue;
          requireValid(type === 'blob' && mode === '100644' &&
            typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 && size <= maxFile);
          total += size;
          requireValid(total <= maxTotal && blobs.length < 128);
          blobs.push({ path, sha, size });
        }
        // A file cannot also be a directory, even under a case-insensitive checkout.
        const filePaths = new Set(blobs.map(blob => blob.path.toLowerCase()));
        for (const path of paths) {
          for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
            requireValid(!filePaths.has(path.slice(0, i)));
          }
        }
        const files: File[] = [];
        for (const { path, sha, size } of blobs) {
          const blob = await get(`blobs/${sha}`, 4096 + 2 * size);
          requireValid(blob.sha === sha && blob.size === size && blob.encoding === 'base64' && typeof blob.content === 'string');
          const content = blob.content.replace(/[\r\n]/g, '');
          const bytes = Buffer.from(content, 'base64');
          requireValid(bytes.length === size && bytes.toString('base64') === content &&
            createHash('sha1').update(`blob ${size}\0`).update(bytes).digest('hex') === sha);
          files.push({ path, sha, content });
        }
        return { repo, revision, tree, files };
      } finally {
        await api('/installation/token', token, 'DELETE');
      }
    } catch {
      throw new Error('GitHub source import failed');
    }
  };
}
