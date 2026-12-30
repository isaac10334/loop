// Child of the disposable recovery drill. Keep synthetic sign-ins in process.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Database } from 'bun:sqlite';
import type { DeskCommand, DeskView, IdentityProvider, ReleasePin } from '../../tooling/cloud-auth/contracts';
import { DeskStore } from '../../tooling/cloud-auth/desk';
import { createAuth } from '../../tooling/cloud-auth/server';
import { serve } from '../../tooling/cloud-auth/serve';

type Binding = { orgId: string; projectId: string };
const input = createInterface({ input: process.stdin });
const lines = input[Symbol.asyncIterator]();
const config = (await lines.next()).value;
assert(config, 'Missing disposable desk configuration');
const { db, binding, pins, origin: writer, token, registryOrgId, registryProjectId, cert, key } = JSON.parse(config) as {
  db: string; binding?: Binding; pins: ReleasePin[]; origin: string; token: string;
  registryOrgId: string; registryProjectId: string; cert: string; key: string;
};
const origin = 'https://desk.test', issuer = 'https://issuer.test', organizationId = 'org_test', tenant = 'sandbox';
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const environment = sha(JSON.stringify(['client_test', issuer, organizationId]));
const invitations = ['owner', 'guest'].map(principal => ({ principal, subject: principal, issuer, organizationId, tenant }));
const provider: IdentityProvider = {
  async start() { return { url: issuer, state: 'test', codeVerifier: 'test' }; },
  async exchange(subject) {
    // The provider recognizes even the uninvited account. The desk must refuse it.
    return { subject, issuer, organizationId, sessionId: crypto.randomUUID(), expiresAt: Date.now() + 300_000 };
  },
  async active() { return true; },
  async revoke() {},
};

function seed(): Binding {
  const desk = new DeskStore(db, { environment, bootstrap: true });
  function write(command: DeskCommand) {
    const result = desk.access(invitations[0], new Set(invitations), command);
    assert.equal(result.status, 200);
    return result.organizations[0];
  }
  try {
    const { id: orgId, version } = write({ action: 'organization', name: 'Studio' });
    const project = write({ action: 'project', orgId, version, name: 'Sketch' });
    const member = { orgId, principal: 'guest' };
    const invited = write({ action: 'invite', ...member, version: project.version });
    const edited = write({ action: 'role', ...member, version: invited.version, role: 'editor' });
    write({ action: 'remove', ...member, version: edited.version });
    return { orgId, projectId: project.projects[0].id };
  } finally {
    desk.close();
  }
}

const target = binding ?? seed();
const registry = { ...target, tenant, origin: writer, token, registryOrgId, registryProjectId };
const draft = Buffer.from('0061736d', 'hex');
const desk = new DeskStore(db, { environment, bootstrap: false });
try {
  desk.requireProject(invitations[0], target.orgId, target.projectId);
  const auth = createAuth({ origin, provider, invitations, desk, registry });
  const request = (path: string, init?: RequestInit) => auth.fetch(new Request(origin + path, init));
  const cookie = (response: Response, name: string) => response.headers.getSetCookie()
    .find(item => item.startsWith(`__Host-loop-${name}=`))?.split(';')[0];
  async function callback(principal: string) {
    const start = await request('/auth/start', { method: 'POST', headers: { origin, 'X-Loop-Action': 'start' } });
    const flow = cookie(start, 'flow');
    assert(flow);
    return request('/auth/callback?state=test&code=' + principal, { headers: { cookie: flow } });
  }
  async function login(principal: string) {
    const session = cookie(await callback(principal), 'session');
    assert(session);
    const response = await request('/api/desk', { headers: { cookie: session } });
    assert.equal(response.status, 200);
    const view = await response.json() as DeskView;
    assert.equal(view.principal, principal);
    const send = (version: number, command: unknown) => request('/api/registry', {
      method: 'POST', body: JSON.stringify({ ...target, version, command }),
      headers: { cookie: session, origin, 'Content-Type': 'application/json',
        'X-Loop-Action': 'desk', 'X-Loop-Context': view.context },
    });
    return { view, send };
  }

  assert.equal((await request('/api/desk')).status, 401);
  const denied = await callback('stranger');
  assert.equal(denied.headers.get('location'), '/?error=signin');
  assert.equal(cookie(denied, 'session'), undefined);
  const owner = await login('owner'), guest = await login('guest');
  assert.equal(owner.view.organizations.length, 1);
  const org = owner.view.organizations[0];
  assert.equal(org.id, target.orgId);
  assert.equal(org.role, 'owner');
  assert.deepEqual(org.members, [{ principal: 'owner', role: 'owner' }]);
  assert.deepEqual(org.projects, [{ id: target.projectId, name: 'Sketch' }]);
  assert.deepEqual(guest.view.organizations, []);
  assert.equal((await guest.send(org.version, { action: 'list' })).status, 403);
  const listing = await owner.send(org.version, { action: 'list' });
  assert.equal(listing.status, 200);
  const { releases } = await listing.json() as { releases: ReleasePin[] };
  const keys = (rows: ReleasePin[]) => rows.map(row => row.releaseId + ':' + row.digest).sort();
  assert.deepEqual(keys(releases), keys(pins));
  if (!binding) {
    const intent = { action: 'publish', name: 'draft', version: '1', world: 'demo', digest: sha('unfinished') };
    const staged = await owner.send(org.version, { action: 'stage', intent, offset: 0, base64: draft.toString('base64') });
    assert.equal(staged.status, 200);
  }
} finally {
  desk.close();
}

// A new writer origin changes the upload binding. Check preservation without resuming the transfer.
const closed = new Database(db, { readonly: true });
try {
  assert.deepEqual(closed.query('PRAGMA integrity_check').values(), [['ok']]);
  assert.deepEqual(closed.query('SELECT hex(bytes) FROM registry_uploads').values(), [[draft.toString('hex').toUpperCase()]]);
  assert.deepEqual(closed.query("SELECT status FROM audit WHERE action='remove'").values(), [[200]]);
} finally {
  closed.close();
}

// Reopen the same pair with the supervised TLS listener for the parent's readiness probe.
// No client on loopback may exchange a synthetic code for a session.
const listener = await serve({ ...provider, async exchange() { throw Error('Sign-in disabled'); } },
  invitations, 8791, db, undefined, registry, { origin, certFile: cert, keyFile: key }, { environment, bootstrap: false });
try {
  console.log(JSON.stringify(target));
  assert.equal((await lines.next()).value, 'stop');
} finally {
  input.close();
  await listener.stop(true);
}
