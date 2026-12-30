import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';

type Resource = { owner: string; version: number };
type Lease = { client: string; version: number };
type Outcome = 'committed' | 'absent' | 'unknown';

// The trusted controller alone opens the store, installs endpoints and grants
// leases to authenticated clients. Each service owns one transferable resource.
export class Service {
  private readonly db: Database;
  private readonly leases = new Map<string, Lease>();
  private readonly epoch: number;

  constructor(path: string, private readonly service: string, readonly endpoint: string, mode: 'create' | 'resume') {
    this.db = new Database(path, { strict: true, readwrite: true, create: mode === 'create' });
    try {
      this.db.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=FULL;');
      if (mode === 'create') this.db.exec(`
        CREATE TABLE IF NOT EXISTS services(
          id TEXT PRIMARY KEY, endpoint TEXT, epoch INTEGER, owner TEXT, version INTEGER);
        CREATE TABLE IF NOT EXISTS revoked(service TEXT, client TEXT, PRIMARY KEY(service, client));
        CREATE TABLE IF NOT EXISTS receipts(
          service TEXT, operation TEXT, sender TEXT, recipient TEXT, PRIMARY KEY(service, operation));
      `);
      // Never bootstrap an empty history on reconnect.
      const sql = mode === 'create'
        ? "INSERT INTO services(endpoint,id,epoch,owner,version) VALUES (?, ?, 1, 'alice', 0)"
        : 'UPDATE services SET endpoint=?, epoch=epoch+1 WHERE id=?';
      const installed = this.db.query<{ epoch: number }, [string, string]>(
        sql + ' RETURNING epoch',
      ).get(endpoint, service);
      if (!installed) throw new Error('unknown service');
      this.epoch = installed.epoch;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    this.leases.clear();
    this.db.close();
  }

  private current(): Resource {
    const row = this.db.query<Resource, [string, string, number]>(
      'SELECT owner, version FROM services WHERE id=? AND endpoint=? AND epoch=?',
    ).get(this.service, this.endpoint, this.epoch);
    if (!row) throw new Error('fenced endpoint');
    return row;
  }

  private member(client: string) {
    if (!['alice', 'bob', 'carol'].includes(client) ||
        this.db.query('SELECT 1 FROM revoked WHERE service=? AND client=?').get(this.service, client)) {
      throw new Error('denied');
    }
  }

  grant(client: string) {
    return this.db.transaction(() => {
      const { version } = this.current();
      this.member(client);
      const handle = randomUUID();
      this.leases.set(handle, { client, version });
      return handle;
    })();
  }

  release(handle: string) {
    this.leases.delete(handle);
  }

  revoke(client: string) {
    this.db.transaction(() => {
      this.current();
      this.db.run('INSERT OR IGNORE INTO revoked VALUES (?, ?)', [this.service, client]);
    }).immediate();
  }

  private authorize(handle: string) {
    const resource = this.current();
    const lease = this.leases.get(handle);
    if (!lease) throw new Error('invalid handle');
    this.member(lease.client);
    return { resource, lease };
  }

  inspect(handle: string) {
    return this.db.transaction(() => this.authorize(handle).resource)();
  }

  private receipt(sender: string, operation: string, to: string): Outcome {
    if (!operation) throw new Error('missing operation');
    const row = this.db.query<{ sender: string; recipient: string }, [string, string]>(
      'SELECT sender, recipient FROM receipts WHERE service=? AND operation=?',
    ).get(this.service, operation);
    if (!row) return 'absent';
    if (row.sender !== sender || row.recipient !== to) throw new Error('operation conflict');
    return 'committed';
  }

  reconcile(handle: string, operation: string, to: string): Outcome {
    try {
      return this.db.transaction(() => {
        const { lease } = this.authorize(handle);
        return this.receipt(lease.client, operation, to);
      })();
    } catch (error) {
      // A partition from the sole authority cannot establish absence.
      if (error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY') return 'unknown';
      throw error;
    }
  }

  transfer(handle: string, operation: string, to: string, checkpoint?: (phase: 'before' | 'after') => void): Outcome {
    // Serialize the fence and grant checks with both durable changes.
    const changed = this.db.transaction(() => {
      const { lease, resource } = this.authorize(handle);
      if (this.receipt(lease.client, operation, to) === 'committed') return false;
      this.member(to);
      if (lease.client !== resource.owner || lease.version !== resource.version || to === lease.client) {
        throw new Error('ownership required');
      }
      this.db.run('UPDATE services SET owner=?, version=version+1 WHERE id=?', [to, this.service]);
      this.db.run('INSERT INTO receipts VALUES (?, ?, ?, ?)', [this.service, operation, lease.client, to]);
      checkpoint?.('before');
      return true;
    }).immediate();
    if (changed) checkpoint?.('after');
    return 'committed';
  }
}
