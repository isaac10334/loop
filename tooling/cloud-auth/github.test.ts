import { expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { createGitHub } from './github';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const binding = { installationId: 7, repositoryId: 9, repo: 'team/project' };
const revision = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const path = 'src/main.ts';
const bytes = Buffer.from('export const greeting = "こんにちは";\n');
const size = bytes.length;
const sha = createHash('sha1').update(`blob ${size}\0`).update(bytes).digest('hex');
const content = bytes.toString('base64');
const entry = { type: 'blob', mode: '100644', path, sha, size };
const root = `/repos/${binding.repo}`;
const routes = [`${root}/installation`, '/app/installations/7/access_tokens', root,
  `${root}/git/commits/${revision}`, `${root}/git/trees/${tree}?recursive=1`, `${root}/git/blobs/${sha}`, '/installation/token'];

function fixture(overrides: Partial<Record<number, object>> = {}) {
  const repository = { id: 9, full_name: 'team/project' };
  const replies = [
    { id: 7, app_id: 42, repository_selection: 'selected', suspended_at: null },
    { token: 'fixture-token', repository_selection: 'selected', repositories: [repository], permissions: { contents: 'read', metadata: 'read' } },
    repository, { sha: revision, tree: { sha: tree } },
    { sha: tree, truncated: false, tree: [{ type: 'tree', mode: '040000', path: 'src', sha: 'c'.repeat(40) }, entry] },
    { sha, size, encoding: 'base64', content: content.slice(0, 16) + '\n' + content.slice(16) + '\n' },
  ];
  const calls: RequestInit[] = [];
  const seen: string[] = [];
  const request = (async (url: string, init: RequestInit) => {
    calls.push(init);
    seen.push(url);
    const i = routes.findIndex(route => url === 'https://api.github.com' + route);
    const override = overrides[i];
    if (override instanceof Error) throw override;
    if (override instanceof Response) return override;
    if (i === 6) return new Response(null, { status: 204 });
    return Response.json({ ...replies[i], ...override }, { status: i === 1 ? 201 : 200 });
  }) as typeof fetch;
  const read = createGitHub({ appId: '42', privateKey, request });
  return { read, seen, calls, run: () => read(binding, revision) };
}

const denied = 'GitHub source import failed';
test('signs a short-lived App JWT, requests one read-only repository and returns verified base64 bytes before disposal', async () => {
  const { run, seen, calls } = fixture();
  expect(await run()).toEqual({ repo: binding.repo, revision, tree, files: [{ path, sha, content }] });
  expect(seen).toEqual(routes.map(route => 'https://api.github.com' + route));
  expect(calls.map(c => c.method)).toEqual(['GET', 'POST', 'GET', 'GET', 'GET', 'GET', 'DELETE']);
  expect(calls.every(c => c.redirect === 'error' && c.signal)).toBe(true);
  expect(JSON.parse(String(calls[1].body))).toEqual({ repository_ids: [9], permissions: { contents: 'read' } });
  const auth = calls.map(c => new Headers(c.headers).get('authorization')!);
  expect(auth[0]).toBe(auth[1]);
  expect(auth.slice(2).every(value => value === 'Bearer fixture-token')).toBe(true);
  const [header, payload, signature] = auth[0].slice(7).split('.');
  expect(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
  expect(JSON.parse(Buffer.from(header, 'base64url').toString()).alg).toBe('RS256');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  expect(claims.iss).toBe('42');
  expect(claims.iat).toBeLessThan(Date.now() / 1000);
  expect(claims.exp).toBeGreaterThan(Date.now() / 1000);
  expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
});

test('invalid binding or mutable ref never reaches GitHub', async () => {
  const { read, calls } = fixture();
  for (const patch of [{ repo: 'team/..' }, { repo: 'team/project?ref=x' }, { installationId: -1 }, { repositoryId: 1.1 }]) {
    await expect(read({ ...binding, ...patch }, revision)).rejects.toThrow(denied);
  }
  await expect(read(binding, 'main')).rejects.toThrow(denied);
  expect(calls).toHaveLength(0);
});

test('wrong, suspended, revoked, redirected or all-repository installation cannot mint tokens', async () => {
  for (const patch of [{ id: 8 }, { app_id: 41 }, { suspended_at: 'today' }, { repository_selection: 'all' },
    new Response(null, { status: 404 }), Response.redirect('https://example.org')]) {
    const { run, calls } = fixture({ 0: patch });
    await expect(run()).rejects.toThrow(denied);
    expect(calls).toHaveLength(1);
  }
});

test('unexpected grant, repository, commit, tree or blob fails closed and revokes even after transport errors', async () => {
  for (const patch of [
    { 1: { repository_selection: 'all' } }, { 1: { repositories: [] } }, { 1: { permissions: { contents: 'write' } } },
    { 1: { permissions: { contents: 'read', issues: 'read' } } }, { 2: { id: 10 } }, { 2: { full_name: 'other/project' } },
    { 2: new Response(null, { status: 401 }) }, { 3: { sha: tree } }, { 4: { sha: revision } }, { 4: { truncated: true } },
    { 5: { content: '!' + content } }, { 5: { content: Buffer.alloc(size).toString('base64') } }, { 5: { sha: tree } },
    { 5: { encoding: 'utf-8' } }, { 5: { size: size + 1 } }, { 5: { padding: ' '.repeat(8192) } },
    { 5: new Error('fixture-token') }, { 6: new Response(null, { status: 500 }) },
  ]) {
    const { run, calls } = fixture(patch);
    await expect(run()).rejects.toThrow(denied);
    expect(calls.at(-1)?.method).toBe('DELETE');
  }
});

test('rejects unsafe or ambiguous paths, links, submodules and oversize snapshots before fetching bytes', async () => {
  const many = (count: number, size: number) => Array.from({ length: count }, (_, i) => ({ ...entry, path: `f${i}`, size }));
  for (const entries of [
    ...['../x', '/x', 'a//b', 'a/./b', 'a\\b', 'C:/x', '.Git/config', 'nul.txt', 'x\0'].map(path => [{ ...entry, path }]),
    [entry, { ...entry, path: 'SRC' }], [entry, { ...entry, path: path.toUpperCase() }], [{ ...entry, mode: '100755' }], [{ ...entry, mode: '120000' }], [{ ...entry, type: 'commit', mode: '160000' }],
    many(1, -1), many(1, 262145), many(9, 262144), many(129, 0), many(513, 0),
  ]) {
    const { run, calls } = fixture({ 4: { tree: entries } });
    await expect(run()).rejects.toThrow(denied);
    expect(calls).toHaveLength(6);
    expect(calls.at(-1)?.method).toBe('DELETE');
  }
});

test('GitHub refuses proxy and verbose fetch settings before startup and dispatch', async () => {
  // Isolate mutations because Bun can retain proxy settings after deletion.
  const child = Bun.spawn([process.execPath, '--no-env-file', '-e', `
    import { createGitHub } from './github.ts';
    import { generateKeyPairSync } from 'node:crypto';
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const options = { appId: '42', privateKey, request() { process.exit(2); } };
    const run = createGitHub(options);
    for (const key of ['BUN_VERBOSE_FETCH', 'HTTPS_PROXY']) {
      process.env[key] = key === 'HTTPS_PROXY' ? 'http://127.0.0.1:1' : '1';
      try { createGitHub(options); process.exit(1); } catch (error) {
        if (!error.message.includes('without proxy')) throw error;
      }
      try { await run(${JSON.stringify(binding)}, '${revision}'); process.exit(1); } catch (error) {
        if (error.message !== '${denied}') throw error;
      }
      delete process.env[key];
    }
  `], { cwd: import.meta.dir, stdout: 'ignore', stderr: 'inherit' });
  expect(await child.exited).toBe(0);
});
