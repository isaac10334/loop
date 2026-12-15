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
  const data = join(dir, 'server');
  const server = Bun.spawn([cli, 'cloud', 'serve', '--bind', '127.0.0.1:0', '--data-dir', data], {
    cwd: dir, env: { ...process.env, USERPROFILE: dir, HOME: dir, LOOP_CLOUD_DB_URL: '', LOOP_CLOUD_BLOB_STORE: '', LOOP_CLOUD_ADMIN_TOKEN: '', LOOP_CLOUD_GITHUB_WEBHOOK_SECRET: '' },
    stdout: 'ignore', stderr: 'pipe',
  });
  const children = new Set<ReturnType<typeof Bun.spawn>>();
  try {
    // Use the address printed by our own successful ephemeral bind, never probe another service.
    const reader = server.stderr.getReader();
    let log = '';
    while (!/listening on http:\/\/127\.0\.0\.1:\d+/.test(log)) {
      const read = await Promise.race([reader.read(), Bun.sleep(10000).then(() => { throw new Error('server startup timed out'); })]);
      if (read.done) throw new Error(`server exited: ${log}`);
      log += new TextDecoder().decode(read.value);
    }
    const url = log.match(/http:\/\/127\.0\.0\.1:\d+/)![0];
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
    server.kill(); await server.exited;
    const offline = await result(host('b', b.token)); expect(offline.exit).not.toBe(0); expect(offline.value.error).toBeTruthy();
  } finally {
    for (const child of children) { child.kill(); await child.exited; }
    server.kill(); await server.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
