import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeskStore } from './desk';

const owner = { issuer: 'https://example.test', organizationId: 'provider-org', tenant: 'red', subject: 'owner-id', principal: 'owner-account' };
const member = { ...owner, subject: 'second-id', principal: 'second-account' };
const grants = new Set([owner, member]);
const create = { action: 'organization', name: 'Private label' } as const;

test('service state cannot be recreated, rebound or repaired by a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-service-'));
  const path = join(dir, 'desk.sqlite');
  const settings = { bootstrap: false, environment: 'staging' };
  const bootstrap = () => new DeskStore(path, { ...settings, bootstrap: true });
  try {
    expect(() => new DeskStore(path, settings)).toThrow();
    const desk = bootstrap();
    const created = desk.access(owner, grants, create);
    if (created.status !== 200) throw Error('create failed');
    const org = created.organizations[0].id;
    const saved = desk.access(owner, grants, { action: 'project', orgId: org, version: 1, name: 'Desk' });
    if (saved.status !== 200) throw Error('project failed');
    desk.close();
    expect(bootstrap).toThrow();
    expect(() => new DeskStore(path, { ...settings, environment: 'other' })).toThrow();
    const restored = new DeskStore(path, settings);
    const project = saved.organizations[0].projects[0].id;
    restored.requireProject(owner, org, project);
    expect(() => restored.requireProject({ ...owner, tenant: 'other' }, org, project)).toThrow();
    expect(() => restored.requireProject(owner, org, 'missing')).toThrow();
    restored.close();
    for (const table of ['github_events', 'github_imports']) {
      const incomplete = new Database(path);
      incomplete.exec(`ALTER TABLE ${table} RENAME TO missing`);
      incomplete.close();
      expect(() => new DeskStore(path, settings)).toThrow();
      const recover = new Database(path);
      recover.exec(`ALTER TABLE missing RENAME TO ${table}`);
      recover.close();
    }
    const broken = new Database(path);
    broken.exec('DROP TABLE members');
    broken.close();
    expect(() => new DeskStore(path, settings)).toThrow();
    const other = join(dir, 'unrelated.sqlite');
    new DeskStore(other).close();
    expect(() => new DeskStore(other, settings)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restart retains grants and project IDs, not authority for a rebound principal or tenant', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-desk-'));
  const path = join(dir, 'desk.sqlite');
  let desk = new DeskStore(path);
  try {
    const created = desk.access(owner, grants, create);
    if (created.status !== 200) throw Error('create failed');
    const orgId = created.organizations[0].id;
    expect(desk.access(owner, grants, create).status).toBe(409);
    expect(desk.access(owner, grants, { action: 'invite', orgId, version: 1, principal: member.principal }).status).toBe(200);
    const rebound = new Set([owner, { ...member, subject: 'replacement' }]);
    expect(desk.access(owner, rebound, { action: 'role', orgId, version: 2, principal: member.principal, role: 'editor' }).status).toBe(409);
    const project = { action: 'project', orgId, version: 2, name: 'Project label' } as const;
    expect(desk.access(member, grants, project).status).toBe(403);
    const saved = desk.access(owner, grants, project);
    expect(saved.status).toBe(200);
    desk.close();
    desk = new DeskStore(path);
    expect(desk.access(owner, grants)).toEqual(saved);
    expect(desk.access(member, grants)).toMatchObject({ organizations: [{ role: 'viewer', projects: [{ name: project.name }] }] });
    for (const rebound of [{ ...owner, subject: 'replacement' }, { ...owner, organizationId: 'different' },
      { ...owner, issuer: 'https://other.test' }, { ...owner, tenant: 'blue' }]) {
      expect(desk.access(rebound, new Set([rebound]))).toEqual({ status: 200, organizations: [] });
    }
    expect(desk.access(owner, grants, { action: 'remove', orgId, version: 3, principal: member.principal }).status).toBe(200);
    desk.close();
    desk = new DeskStore(path);
    expect(desk.access(member, grants)).toEqual({ status: 200, organizations: [] });
    // Another creator's private name is neither reserved nor disclosed by a conflict.
    expect(desk.access(member, grants, create).status).toBe(200);
    using audit = new Database(path);
    const events = audit.query('SELECT * FROM audit ORDER BY rowid').all();
    expect(events).toMatchObject([{ action: 'organization', status: 200 }, { status: 409 }, { action: 'invite' },
      { action: 'role', status: 409 }, { action: 'project', status: 403, org: null }, { action: 'project', status: 200, org: orgId },
      { action: 'remove', status: 200 }, { action: 'organization', status: 200 }]);
    for (const value of [...Object.values(owner), ...Object.values(member), create.name, project.name]) {
      expect(JSON.stringify(events)).not.toContain(`"${value}"`);
    }
    audit.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'offline'); END");
    const before = desk.access(owner, grants);
    expect(() => desk.access(owner, grants, { ...project, name: 'Unsaved', version: 4 })).toThrow();
    expect(desk.access(owner, grants)).toEqual(before);
  } finally {
    desk.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
