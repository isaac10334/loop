import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Disposable, single-parent Git history for trusted text fixtures. No checkout or remote. */
export function gitFixture(files: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), 'loop-proposal-'));
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd,
    GIT_CONFIG_GLOBAL: join(cwd, 'empty-config'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  };
  function git(args: string[], input = '') {
    return execFileSync('git', args, { cwd, env, input, encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  }
  function oid(sha: string) {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Expected full Git object ID');
    return sha;
  }
  function write(parent: string | null, tree: Record<string, string>) {
    git(['read-tree', '--empty']);
    const entries = Object.entries(tree).map(([path, content]) => {
      if (path.includes('\0')) throw new Error('Invalid Git path');
      const blob = git(['hash-object', '-w', '--stdin'], content).trim();
      return `100644 ${blob}\t${path}\0`;
    });
    git(['update-index', '-z', '--index-info'], entries.join(''));
    const id = git(['write-tree']).trim();
    return git(['commit-tree', id, ...(parent === null ? [] : ['-p', oid(parent)]), '-m', 'Proposal fixture']).trim();
  }
  // Read immutable objects once, then isolate each caller's copy.
  const objects = new Map<string, { parent: string | null; files: Record<string, string> }>();
  function read(sha: string) {
    const cached = objects.get(sha);
    if (cached) return structuredClone(cached);
    const commit = git(['cat-file', 'commit', oid(sha)]);
    const parents = commit.split('\n\n')[0]!.split('\n').filter(line => line.startsWith('parent '));
    if (parents.length > 1) throw new Error('Expected linear Git history');
    const entries = git(['ls-tree', '-rz', sha]).split('\0').filter(Boolean);
    const files: Record<string, string> = Object.fromEntries(entries.map(entry => {
      const match = /^100644 blob ([0-9a-f]{40})\t(.+)$/s.exec(entry);
      if (!match) throw new Error('Expected regular Git file');
      return [match[2]!, git(['cat-file', 'blob', match[1]!])];
    }));
    const object = { parent: parents.length ? oid(parents[0]!.slice(7)) : null, files };
    objects.set(sha, object);
    return structuredClone(object);
  }
  function close() {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
  try {
    git(['init', '--quiet', '--bare', '--template=', '--object-format=sha1', '.']);
    const base = write(null, files);
    return { base, commit: (parent: string, next: Record<string, string>) => write(parent, next), read, close };
  } catch (error) {
    close();
    throw error;
  }
}
