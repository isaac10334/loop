import { test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '../../..');
const cli = resolve(process.env.LOOP_TEST_BINARY??join(root, 'target/debug', process.platform==='win32'?'loop.exe':'loop'));
const artifact = join(root, 'contracts/workspace-dag/repo-dag-planner/target/wasm32-wasip2/release/loop_repo_dag_planner.wasm');

test('private registry: two independent processes pin bytes, revocation and disconnect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-registry-proof-'));
  const children = new Set<ReturnType<typeof Bun.spawn>>();
  const startServer = async (name: string, key?: string) => {
    const server = Bun.spawn([cli, 'cloud', 'serve', '--bind', '127.0.0.1:0', '--data-dir', join(dir, name)], {
      cwd: dir, env: { ...process.env, USERPROFILE: dir, HOME: dir, LOOP_CLOUD_DB_URL: undefined, LOOP_CLOUD_BLOB_STORE: undefined, LOOP_CLOUD_ADMIN_TOKEN: key, LOOP_CLOUD_GITHUB_WEBHOOK_SECRET: undefined },
      stdout: 'ignore', stderr: 'pipe',
    });
    children.add(server);
    // Use the address printed by our own successful ephemeral bind, never probe another service.
    const reader = server.stderr.getReader();
    let log = '';
    while (!/listening on http:\/\/127\.0\.0\.1:\d+/.test(log)) {
      const read = await Promise.race([reader.read(), Bun.sleep(10000).then(() => { throw new Error('server startup timed out'); })]);
      if (read.done) throw new Error(`server exited: ${log}`);
      log += new TextDecoder().decode(read.value);
    }
    return { server, url: log.match(/http:\/\/127\.0\.0\.1:\d+/)![0] };
  };
  try {
    const { server, url } = await startServer('server');
    const api = async (path: string, method = 'GET', token?: string, body?: unknown) => {
      const response = await fetch(url + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000) });
      return { status: response.status, body: await response.json() as any };
    };
    const org = await api('/api/v1/orgs', 'POST', undefined, { slug: 'proof', display_name: 'Proof' });
    expect(org.status).toBe(201);
    const admin = org.body.token as string;
    const mkToken = async (label: string) => {
      const r = await api('/api/v1/tokens', 'POST', admin, { label, scopes: ['read'] });
      expect(r.status).toBe(201); return r.body;
    };
    const a = await mkToken('host-a'), b = await mkToken('host-b');
    // This API records a job, but provides no remote worker completion endpoint.
    const work = { org_slug: 'proof', project_slug: 'default', idempotency_key: 'duplicate', source_name: 'planner-work', wit_world: 'loop:workspace-dag/planner@0.1.0' };
    const first = await api('/api/v1/builds', 'POST', admin, work);
    const duplicate = await api('/api/v1/builds', 'POST', admin, work);
    expect(first.status).toBe(201); expect(duplicate.status).toBe(200);
    expect(duplicate.body.idempotent_hit).toBe(true); expect(duplicate.body.job.id).toBe(first.body.job.id);
    const canceled = await api(`/api/v1/builds/${first.body.job.id}/cancel`, 'POST', admin);
    expect(canceled.status).toBe(200); expect(canceled.body.job.lease_generation).toBe(first.body.job.lease_generation + 1);
    const staleReplay = await api('/api/v1/builds', 'POST', admin, work);
    expect(staleReplay.body.job.status).toBe('canceled'); expect(staleReplay.body.job.id).toBe(first.body.job.id);
    expect((await api(`/api/v1/builds/${first.body.job.id}/cancel`, 'POST', admin)).status).toBe(404);
    const bytes = readFileSync(artifact), digest = createHash('sha256').update(bytes).digest('hex');
    const publish = await api('/api/v1/components', 'POST', admin, { org_slug: 'proof', project_slug: 'default', name: 'planner', version: '0.1.0', wit_world: 'loop:workspace-dag/planner@0.1.0', wasm_base64: bytes.toString('base64'), expected_sha256: digest });
    expect(publish.status).toBe(201); expect(publish.body.component.digest).toBe(digest);
    const host = (name: string, token: string, delay = 0, pin=digest) => {
      const home = join(dir, name); mkdirSync(home, { recursive: true });
      const p = Bun.spawn([process.execPath, join(import.meta.dir, 'host.ts')], { cwd: home, env: { ...process.env, USERPROFILE: home, HOME: home }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
      children.add(p); p.stdin.write(JSON.stringify({ url, token, digest, delay, cli, pin })); p.stdin.end(); return p;
    };
    const result = async (p: ReturnType<typeof host>) => { const text = await new Response(p.stdout).text(); const exit = await p.exited; children.delete(p); return { exit, value: JSON.parse(text) }; };
    const [ra, rb] = await Promise.all([result(host('a', a.token)), result(host('b', b.token))]);
    for (const r of [ra, rb]) { expect(r.exit).toBe(0); expect(r.value.status).toBe(200); expect(r.value.digest).toBe(digest); expect(r.value.length).toBe(bytes.length); }
    expect(ra.value.plan.order).toEqual(['rust-core-wasm-check','ts-workspace-conformance']);
    expect(rb.value.plan).toEqual(ra.value.plan);
    const wrong=await result(host('b',b.token,0,'0'.repeat(64)));
    expect(wrong.exit).not.toBe(0); expect(wrong.value.error).toContain('pin mismatch');
    // The delayed process has not yet made its HTTP request when its token is revoked.
    const delayed = host('a', a.token, 500);
    expect((await api(`/api/v1/tokens/${a.token_id}`, 'DELETE', admin)).status).toBe(200);
    const revoked = await result(delayed); expect(revoked.value.status).toBe(401);
    const stillLive = await result(host('b', b.token)); expect(stillLive.value.digest).toBe(digest);
    // Disconnect the process before it sends; then disconnect the registry itself.
    const disconnected = host('b', b.token, 5000); disconnected.kill(); await disconnected.exited; children.delete(disconnected);
    const fork = (...args: string[]) => Bun.spawnSync([cli, 'cloud', 'fork', digest, '--url', url, '--org', 'proof', '--token', admin, ...args], { cwd: dir });
    const copy = fork('--name', 'planner-copy');
    expect(copy.exitCode).toBe(0);
    expect(fork().exitCode).not.toBe(0); // now ambiguous
    const parent = JSON.parse(copy.stdout.toString()).component.release_id;
    const nested = fork('--release-id', parent, '--name', 'nested');
    expect(nested.exitCode).toBe(0);
    expect(JSON.parse(nested.stdout.toString()).component.forked_from_release_id).toBe(parent);
    const snapshot = await api('/api/v1/export', 'POST', admin, { org_slug: 'proof' });
    expect(snapshot.status).toBe(200);
    await Bun.write(join(dir, 'backup.json'), JSON.stringify(snapshot.body));
    server.kill(); await server.exited; children.delete(server);
    const offline = await result(host('b', b.token)); expect(offline.exit).not.toBe(0); expect(offline.value.error).toBeTruthy();

    const key = crypto.randomUUID();
    const destination = await startServer('restore', key);
    const restore = (...args: string[]) => Bun.spawnSync([cli, 'cloud', 'import', 'backup.json', '--url', destination.url, '--admin-token', key, ...args], { cwd: dir });
    expect(restore().exitCode).not.toBe(0); // no accidental data-only restore
    expect(restore('--token-out', 'backup.json').exitCode).not.toBe(0); // never overwrite
    const imported = restore('--token-out', 'tenant-token');
    expect(imported.exitCode).toBe(0);
    const fresh = readFileSync(join(dir, 'tenant-token'), 'utf8');
    expect(fresh.length > 32 && fresh !== admin).toBe(true);
    expect((imported.stdout.toString() + imported.stderr.toString()).includes(fresh)).toBe(false);
    const get = (token: string) => fetch(`${destination.url}/api/v1/blobs/${digest}`, { headers: { authorization: `Bearer ${token}` } });
    expect((await get(admin)).status).toBe(401);
    const restored = await get(fresh);
    expect(restored.status).toBe(200);
    expect(createHash('sha256').update(await restored.bytes()).digest('hex')).toBe(digest);

    // Commit the restore but lose its reply. The client must already own the secret.
    const lost = await startServer('lost-reply', key);
    let forwarded = 0;
    let sentAuth: string | null = 'no request';
    const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
      sentAuth = req.headers.get('authorization');
      if (req.method !== 'POST') return new Response('rejected', { status: 401 });
      const response = await fetch(lost.url + '/api/v1/import', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-loop-admin-token': key }, body: await req.text(),
      });
      if (response.ok) forwarded++;
      await response.body?.cancel();
      return new Response('upstream response lost', { status: 502 });
    }});
    try {
      const run = async (...args: string[]) => {
        const p = Bun.spawn([cli, 'cloud', ...args, '--url', proxy.url.href], {
          cwd: dir, env: { ...process.env, USERPROFILE: dir, HOME: dir, LOOP_CLOUD_TOKEN: undefined, LOOP_CLOUD_URL: undefined },
          stdout: 'ignore', stderr: 'ignore',
        });
        children.add(p); const code = await p.exited; children.delete(p); return code;
      };
      expect(await run('import', 'backup.json', '--admin-token', key, '--token-out', 'prepared')).not.toBe(0);
      expect(forwarded).toBe(1);
      const recovery = readFileSync(join(dir, 'prepared'), 'utf8');
      const authenticated = await fetch(`${lost.url}/api/v1/blobs/${digest}`, { headers: { authorization: `Bearer ${recovery}` } });
      expect(authenticated.status).toBe(200);
      expect(createHash('sha256').update(await authenticated.bytes()).digest('hex')).toBe(digest);
      await Bun.write(join(dir, '.loop', 'cloud-auth.json'), JSON.stringify({ url: lost.url, token: recovery }));
      sentAuth = 'no request';
      expect(await run('fetch', digest, '--out', 'discard.wasm')).not.toBe(0);
      expect(sentAuth).toBeNull();
    } finally { proxy.stop(true); }
  } finally {
    for (const child of children) { child.kill(); await child.exited; }
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
