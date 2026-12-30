import { createHash, randomUUID } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { closeSync, openSync } from 'node:fs';
import type { DeskCommand, DeskView, ForkRetry, Invitation, Role } from './contracts';
import { clearUpload, upload, type Chunk, type Publish } from './upload-store';

// Scope durable grants to the operator binding, not just a reusable sandbox or display ID.
const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const scope = (g: Invitation) => digest(g.tenant, g.issuer, g.organizationId);
const account = (g: Invitation) => digest(scope(g), g.subject, g.principal);

type Organization = DeskView['organizations'][number];
type Result = { status: 200; organizations: Organization[] } | { status: 403 | 409 };

export function parseCommand(input: unknown): DeskCommand | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const { action, name, orgId, version, principal, role } = input as Record<string, unknown>;
  const size = Object.keys(input).length;
  if (action === 'organization' || action === 'project') {
    if (typeof name !== 'string' || !name.trim() || name.length > 64 || /[\p{Cc}\p{Cs}]/u.test(name)) return;
    if (action === 'organization') return size === 2 ? { action, name: name.trim() } : undefined;
  }
  if (typeof orgId !== 'string' || !orgId || orgId.includes('\0') || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return;
  if (action === 'project' && size === 4 && typeof name === 'string') return { action, orgId, version, name: name.trim() };
  if (typeof principal !== 'string' || !principal || principal.includes('\0')) return;
  if ((action === 'invite' || action === 'remove') && size === 4) return { action, orgId, version, principal };
  if (action === 'role' && size === 5 && (role === 'viewer' || role === 'editor')) return { action, orgId, version, principal, role };
}

export interface ServiceState {
  environment: string;
  bootstrap: boolean;
}

/** Single-process desk. Own one connection per host; close after stopping requests. */
export class DeskStore {
  private readonly db: Database;

  constructor(path: string, service?: ServiceState) {
    if (service?.bootstrap) closeSync(openSync(path, 'wx', 0o600));
    this.db = new Database(path, { create: !service, readwrite: true, strict: true });
    try {
      this.db.exec('PRAGMA foreign_keys = ON');
      if (service && !service.bootstrap) {
        // Never repair or initialize an incomplete restore during normal service startup.
        const marker = this.db.query('SELECT 1 FROM desk_identity WHERE environment = ? AND schema_version = 1');
        if (!marker.get(service.environment) || this.db.query('PRAGMA foreign_key_check').get()) throw Error('Invalid desk state');
        this.db.exec(`
          SELECT id, scope, name, version, creator FROM organizations LIMIT 0;
          SELECT id, org, name FROM projects LIMIT 0;
          SELECT org, account, principal, role FROM members LIMIT 0;
          SELECT project, repository, revision, tree, files FROM github_imports LIMIT 0;
          SELECT installation, delivery, digest, revoked FROM github_events LIMIT 0;
          SELECT at, actor, action, status, org, target, role FROM audit LIMIT 0;
          SELECT id, actor, binding, at, name, version, release_id, digest FROM fork_retries LIMIT 0;
        `);
        return;
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS organizations (
          id TEXT PRIMARY KEY, scope TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL,
          creator TEXT NOT NULL, UNIQUE(creator, name)
        );
        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY, org TEXT NOT NULL REFERENCES organizations, name TEXT NOT NULL,
          UNIQUE(org, name)
        );
        CREATE TABLE IF NOT EXISTS members (
          org TEXT NOT NULL REFERENCES organizations, account TEXT NOT NULL, principal TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('owner','editor','viewer')),
          PRIMARY KEY(org, principal), UNIQUE(org, account)
        );
        CREATE TABLE IF NOT EXISTS github_imports (
          project TEXT NOT NULL REFERENCES projects, repository INTEGER NOT NULL, revision TEXT NOT NULL,
          tree TEXT NOT NULL, files TEXT NOT NULL, PRIMARY KEY(project, repository, revision)
        );
        CREATE TABLE IF NOT EXISTS github_events (
          installation INTEGER NOT NULL, delivery TEXT NOT NULL, digest TEXT NOT NULL, revoked INTEGER NOT NULL,
          PRIMARY KEY(installation, delivery), UNIQUE(installation, digest)
        );
        CREATE TABLE IF NOT EXISTS audit (
          at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, status INTEGER NOT NULL,
          org TEXT, target TEXT, role TEXT
        );
        CREATE INDEX IF NOT EXISTS audit_actor ON audit(actor);
        CREATE TABLE IF NOT EXISTS fork_retries (
          id TEXT PRIMARY KEY, actor TEXT NOT NULL, binding TEXT NOT NULL, at INTEGER NOT NULL,
          name TEXT NOT NULL, version TEXT NOT NULL, release_id TEXT NOT NULL, digest TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS retry_actor ON fork_retries(actor, binding);
      `);
      if (service) {
        this.db.exec('CREATE TABLE desk_identity(environment TEXT PRIMARY KEY, schema_version INTEGER NOT NULL)');
        this.db.run('INSERT INTO desk_identity VALUES (?, 1)', [service.environment]);
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  // The caller checks live membership first. Staged bytes never carry an approval.
  upload(actor: Invitation, binding: string, intent: Publish, now: number, chunk?: Chunk) {
    return upload(this.db, account(actor), binding, intent, now, chunk);
  }

  clearUpload(actor: Invitation, binding: string, intent: Publish) {
    clearUpload(this.db, account(actor), binding, intent);
  }

  requireProject(tenant: Invitation, orgId: string, projectId: string) {
    const project = this.db.query(`SELECT 1 FROM organizations o JOIN projects p ON p.org = o.id
      JOIN members m ON m.org = o.id AND m.role = 'owner' AND m.account = o.creator
      WHERE o.scope = ? AND o.id = ? AND p.id = ?`);
    if (!project.get(scope(tenant), orgId, projectId)) throw Error('Missing bound desk project');
  }

  recent(actor: Invitation) {
    return this.db.query<NonNullable<DeskView['events']>[number], [string]>(
      'SELECT at, action, status FROM audit WHERE actor=? ORDER BY rowid DESC LIMIT 18').all(account(actor));
  }

  // Separate bounded recovery data, never a request body in audit. Binding includes the
  // local membership revision and both ends of the operator's project mapping.
  saveFork(actor: Invitation, binding: string, fork: Omit<ForkRetry, 'id' | 'at'>, now: number) {
    const key = account(actor);
    this.db.transaction(() => {
      this.db.run('INSERT INTO fork_retries VALUES(?,?,?,?,?,?,?,?)',
        [randomUUID(), key, binding, now, fork.name, fork.version, fork.parent.releaseId, fork.parent.digest]);
      this.db.run(`DELETE FROM fork_retries WHERE actor=? AND rowid NOT IN
        (SELECT rowid FROM fork_retries WHERE actor=? ORDER BY rowid DESC LIMIT 3)`, [key, key]);
    }).immediate();
  }

  forks(actor: Invitation, binding: string, now: number): ForkRetry[] {
    type Row = Omit<ForkRetry, 'parent'> & { release_id: string; digest: string };
    return this.db.query<Row, [string, string, number, number]>(`SELECT id, at, name, version, release_id, digest
      FROM fork_retries WHERE actor=? AND binding=? AND at>? AND at<=? ORDER BY rowid DESC LIMIT 3`)
      .all(account(actor), binding, now - 86_400_000, now)
      .map(({ release_id, digest, ...row }) => ({ ...row, parent: { releaseId: release_id, digest } }));
  }

  takeFork(actor: Invitation, binding: string, now: number, id: string) {
    // Consume before dispatch. A second tab cannot race a retry, even across connections.
    return this.db.transaction(() => {
      const fork = this.forks(actor, binding, now).find(item => item.id === id);
      if (fork) this.db.run('DELETE FROM fork_retries WHERE id=?', [id]);
      return fork;
    }).immediate();
  }

  registryAudit(actor: Invitation, project: string, action: string, status: number, artifact = '') {
    this.db.run('INSERT INTO audit(at,actor,action,status,target) VALUES(?,?,?,?,?)',
      [Date.now(), account(actor), `registry-${action}`, status, digest(scope(actor), project, artifact)]);
  }

  githubEvent(installation: number, delivery: string, hash: string, revoked: boolean) {
    this.db.run('INSERT INTO github_events VALUES(?,?,?,?) ON CONFLICT DO NOTHING',
      [installation, delivery, hash, Number(revoked)]);
  }

  revoked(installation: number) {
    return !!this.db.query('SELECT 1 FROM github_events WHERE installation = ? AND revoked = 1').get(installation);
  }

  // Caller checks current membership synchronously before entering this transaction.
  saveImport(actor: Invitation, project: string, repository: number, pin: { revision: string; tree: string; files: unknown[] }) {
    this.db.transaction(() => {
      const files = JSON.stringify(pin.files);
      const key = [project, repository, pin.revision];
      this.db.run('INSERT INTO github_imports VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING', [...key, pin.tree, files]);
      if (!this.db.query('SELECT 1 FROM github_imports WHERE project=? AND repository=? AND revision=? AND tree=? AND files=?')
        .get(...key, pin.tree, files)) throw Error('Conflicting snapshot');
      this.db.run('INSERT INTO audit(at,actor,action,status,target) VALUES(?,?,?,?,?)',
        [Date.now(), account(actor), 'github-import', 200, digest(scope(actor), project)]);
    }).immediate();
  }

  // No await between the live session check, authorization, mutation and receipt.
  access(actor: Invitation, grants: ReadonlySet<Invitation>, command?: DeskCommand): Result {
    return this.db.transaction((): Result => {
      if (command) {
        const org = command.action === 'organization' ? randomUUID() : command.orgId;
        const status = this.change(actor, grants, org, command);
        // Never copy attacker-supplied IDs, display names, request bodies or session material into audit.
        this.db.run('INSERT INTO audit(at, actor, action, status, org, target, role) VALUES(?,?,?,?,?,?,?)',
          [Date.now(), account(actor), command.action, status, status === 200 ? org : null,
            'principal' in command ? digest(scope(actor), command.principal) : null,
            command.action === 'role' ? command.role : null]);
        if (status !== 200) return { status };
      }
      const rows = this.db.query<Pick<Organization, 'id' | 'name' | 'version' | 'role'>, [string, string]>(`
        SELECT id, name, version, role FROM organizations JOIN members ON org = id
        WHERE scope = ? AND account = ? ORDER BY organizations.rowid
      `).all(scope(actor), account(actor));
      const projects = this.db.query<Organization['projects'][number], [string]>(
        'SELECT id, name FROM projects WHERE org = ? ORDER BY rowid');
      const members = this.db.query<Organization['members'][number], [string]>(
        'SELECT principal, role FROM members WHERE org = ? ORDER BY rowid');
      return { status: 200, organizations: rows.map(row => ({ ...row, projects: projects.all(row.id),
        members: row.role === 'owner' ? members.all(row.id) : [] })) };
    }).immediate();
  }

  private change(actor: Invitation, grants: ReadonlySet<Invitation>, org: string, cmd: DeskCommand): Result['status'] {
    const db = this.db;
    if (cmd.action === 'organization') {
      if (!db.run('INSERT INTO organizations VALUES(?,?,?,1,?) ON CONFLICT(creator,name) DO NOTHING',
        [org, scope(actor), cmd.name, account(actor)]).changes) return 409;
      db.run("INSERT INTO members VALUES(?,?,?,'owner')", [org, account(actor), actor.principal]);
      return 200;
    }
    const current = db.query<{ role: Role; version: number }, [string, string, string]>(`
      SELECT role, version FROM organizations JOIN members ON org = id WHERE id = ? AND scope = ? AND account = ?
    `).get(org, scope(actor), account(actor));
    if (!current || (current.role !== 'owner' && !(current.role === 'editor' && cmd.action === 'project'))) return 403;
    if (cmd.version !== current.version) return 409;
    if (cmd.action === 'project') {
      if (!db.run('INSERT INTO projects VALUES(?,?,?) ON CONFLICT(org,name) DO NOTHING',
        [randomUUID(), org, cmd.name]).changes) return 409;
    } else {
      if (cmd.principal === actor.principal) return 403;
      if (cmd.action === 'remove') {
        // Allow cleanup even after the operator withdraws sign-in.
        if (!db.run("DELETE FROM members WHERE org = ? AND principal = ? AND role != 'owner'", [org, cmd.principal]).changes) return 409;
      } else {
        const target = [...grants].find(g => g.tenant === actor.tenant && g.principal === cmd.principal);
        if (!target) return 403;
        if (cmd.action === 'invite') {
          if (!db.run("INSERT INTO members VALUES(?,?,?,'viewer') ON CONFLICT(org,principal) DO NOTHING",
            [org, account(target), target.principal]).changes) return 409;
        } else if (!db.run("UPDATE members SET role = ? WHERE org = ? AND account = ? AND role != 'owner'",
          [cmd.role, org, account(target)]).changes) return 409;
      }
    }
    db.run('UPDATE organizations SET version = version + 1 WHERE id = ?', [org]);
    return 200;
  }
}
