// Trusted local host API. SQLite is the authority; tokens are bearer capabilities,
// not protection against another process with access to the database file.
import { Database } from 'bun:sqlite';
import { createHash, randomUUID, randomBytes } from 'node:crypto';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const token = () => randomBytes(32).toString('hex');
const json = (x: unknown) => JSON.stringify(x);
type Plan = { schemaVersion: number; digest: string; plan: { id: string; provider: string; args: unknown[]; unavailable: unknown } };
type Lease = { run: string; epoch: number; until: number };
type Row = Record<string, any>;

export class Journal {
  private db: Database;
  constructor(path: string, private readonly clock: () => number = Date.now) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, plan TEXT NOT NULL, plan_hash TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, result TEXT);
      CREATE TABLE IF NOT EXISTS grants(hash TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id), role TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS attempts(run TEXT NOT NULL REFERENCES runs(id), epoch INTEGER NOT NULL, until_ms INTEGER NOT NULL, state TEXT NOT NULL, output TEXT, PRIMARY KEY(run,epoch));
      CREATE TABLE IF NOT EXISTS decisions(run TEXT NOT NULL REFERENCES runs(id), request TEXT NOT NULL, payload TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(run,request));`);
  }
  close() { this.db.close(); }
  private one(sql: string, ...args: any[]): Row | null { return this.db.query(sql).get(...args) as Row | null; }
  private exec(sql: string, ...args: any[]) { this.db.query(sql).run(...args); }
  private tx<T>(f: () => T): T { return this.db.transaction(f).immediate(); }
  private auth(run: string, capability: string, role: 'view' | 'execute') {
    const g = this.one('SELECT role FROM grants WHERE hash=? AND run=? AND revoked=0', hash(capability), run);
    if (!g || (role === 'execute' && g.role !== 'execute')) throw Error('denied');
  }
  private row(run: string) { const r = this.one('SELECT * FROM runs WHERE id=?', run); if (!r) throw Error('unknown run'); return r; }
  create(plan: Plan) {
    if (plan?.schemaVersion !== 1 || !/^[a-f0-9]{64}$/.test(plan.digest) || plan.plan?.provider !== 'local:manifest@1' || typeof plan.plan.id !== 'string' || !Array.isArray(plan.plan.args) || plan.plan.args.length !== 0 || plan.plan.unavailable != null) throw Error('invalid plan');
    const run = randomUUID(), view = token(), execute = token(), serialized = json(plan);
    this.tx(() => { this.exec('INSERT INTO runs(id,plan,plan_hash,state) VALUES(?,?,?,?)', run, serialized, hash(serialized), 'ready'); for (const [t, role] of [[view, 'view'], [execute, 'execute']]) this.exec('INSERT INTO grants(hash,run,role) VALUES(?,?,?)', hash(t!), run, role); });
    return { run, view, execute };
  }
  view(run: string, capability: string) {
    this.auth(run, capability, 'view'); const r = this.row(run);
    const attempts = this.db.query('SELECT epoch,until_ms,state,output FROM attempts WHERE run=? ORDER BY epoch').all(run);
    return { run, plan: JSON.parse(r.plan), state: r.state, epoch: r.epoch, result: r.result === null ? null : JSON.parse(r.result), attempts };
  }
  // Revoke is per grant. Revoking execution fences an in-flight worker, whose
  // external effect remains uncertain even if its process later returns.
  revoke(run: string, execute: string, target: string) { this.tx(() => {
    this.auth(run, execute, 'execute'); const g = this.one('SELECT role FROM grants WHERE run=? AND hash=? AND revoked=0', run, hash(target)); if (!g) throw Error('unknown grant');
    this.exec('UPDATE grants SET revoked=1 WHERE run=? AND hash=?', run, hash(target));
    if (g.role === 'execute') { const r = this.row(run); if (r.state === 'running' || r.state === 'leased') { const next = r.state === 'running' ? 'uncertain' : 'ready'; this.exec('UPDATE attempts SET state=? WHERE run=? AND epoch=?', next === 'ready' ? 'expired' : next, run, r.epoch); this.exec('UPDATE runs SET state=?,epoch=epoch+1 WHERE id=?', next, run); } }
  }); }
  // A trusted administrator holding execute may issue a new scoped capability.
  grant(run: string, execute: string, role: 'view' | 'execute') { return this.tx(() => { this.auth(run, execute, 'execute'); if (role !== 'view' && role !== 'execute') throw Error('invalid role'); const t = token(); this.exec('INSERT INTO grants(hash,run,role) VALUES(?,?,?)', hash(t), run, role); return t; }); }
  lease(run: string, execute: string, durationMs: number): Lease { return this.tx(() => {
    const now = this.clock(); this.auth(run, execute, 'execute'); if (!Number.isSafeInteger(durationMs) || durationMs <= 0 || !Number.isSafeInteger(now) || !Number.isSafeInteger(now + durationMs)) throw Error('invalid lease');
    const r = this.row(run); if (r.state !== 'ready') throw Error('not ready'); const epoch = r.epoch + 1, until = now + durationMs;
    this.exec("INSERT INTO attempts(run,epoch,until_ms,state) VALUES(?,?,?,'leased')", run, epoch, until); this.exec("UPDATE runs SET epoch=?,state='leased' WHERE id=?", epoch, run); return { run, epoch, until };
  }); }
  private current(l: Lease, now: number, state: string) { const r = this.row(l.run); const a = this.one('SELECT * FROM attempts WHERE run=? AND epoch=?', l.run, l.epoch); if (!a || r.epoch !== l.epoch || r.state !== state || a.until_ms !== l.until || now >= a.until_ms) throw Error('stale lease'); return a; }
  // Persist intent before invoking any external effect. A crash after this call
  // cannot safely be retried without an authoritative reconciliation.
  dispatch(l: Lease, execute: string) { this.tx(() => { this.auth(l.run, execute, 'execute'); this.current(l, this.clock(), 'leased'); this.exec("UPDATE attempts SET state='running' WHERE run=? AND epoch=?", l.run, l.epoch); this.exec("UPDATE runs SET state='running' WHERE id=?", l.run); }); }
  output(l: Lease, execute: string, value: unknown) { this.tx(() => { this.auth(l.run, execute, 'execute'); this.current(l, this.clock(), 'running'); const text = json(value); if (typeof text !== 'string') throw Error('invalid output'); this.exec("UPDATE attempts SET state='output',output=? WHERE run=? AND epoch=?", text, l.run, l.epoch); this.exec("UPDATE runs SET state='output' WHERE id=?", l.run); }); }
  // Expiration never guesses whether dispatch took effect.
  expire(run: string, execute: string) { return this.tx(() => { const now = this.clock(); this.auth(run, execute, 'execute'); const r = this.row(run); if (r.state !== 'leased' && r.state !== 'running') throw Error('not leased'); const a = this.one('SELECT * FROM attempts WHERE run=? AND epoch=?', run, r.epoch)!; if (now < a.until_ms) throw Error('lease active'); const next = r.state === 'running' ? 'uncertain' : 'ready'; this.exec('UPDATE attempts SET state=? WHERE run=? AND epoch=?', next === 'ready' ? 'expired' : next, run, r.epoch); this.exec('UPDATE runs SET state=?,epoch=epoch+1 WHERE id=?', next, run); return next; }); }
  // Caller must independently establish absence or supply the externally found
  // output; no claim of exactly-once semantics is made for arbitrary effects.
  reconcile(run: string, execute: string, outcome: { kind: 'absent' } | { kind: 'output'; value: unknown }) { this.tx(() => { this.auth(run, execute, 'execute'); const r = this.row(run); if (r.state !== 'uncertain') throw Error('not uncertain'); const a = this.one("SELECT epoch FROM attempts WHERE run=? AND state='uncertain' ORDER BY epoch DESC LIMIT 1", run)!; if (outcome.kind === 'absent') { this.exec("UPDATE attempts SET state='reconciled-absent' WHERE run=? AND epoch=?", run, a.epoch); this.exec("UPDATE runs SET state='ready' WHERE id=?", run); } else if (outcome.kind === 'output') { const text = json(outcome.value); if (typeof text !== 'string') throw Error('invalid output'); this.exec("UPDATE attempts SET state='output',output=? WHERE run=? AND epoch=?", text, run, a.epoch); this.exec("UPDATE runs SET state='output' WHERE id=?", run); } else throw Error('invalid reconciliation'); }); }
  // Verification runs again inside the transaction against the immutable plan.
  // Request IDs dedupe only an identical payload; a changed payload is denied.
  promote(run: string, execute: string, request: string) { return this.tx(() => {
    this.auth(run, execute, 'execute'); if (!request) throw Error('invalid request'); const r = this.row(run); if (hash(r.plan) !== r.plan_hash) throw Error('plan corrupt');
    const a = this.one("SELECT output FROM attempts WHERE run=? AND state='output' ORDER BY epoch DESC LIMIT 1", run); if (!a) throw Error('no output'); const payload = hash(r.plan + '\n' + a.output); const prior = this.one('SELECT * FROM decisions WHERE run=? AND request=?', run, request);
    if (prior) { if (prior.payload !== payload) throw Error('request key reuse'); return JSON.parse(prior.result); }
    if (r.state !== 'output') throw Error('already promoted'); const plan = JSON.parse(r.plan), out = JSON.parse(a.output); if (!verifyInspect(plan, out)) throw Error('verification failed');
    const result = json(out); this.exec('INSERT INTO decisions(run,request,payload,result) VALUES(?,?,?,?)', run, request, payload, result); this.exec("UPDATE runs SET state='complete',result=? WHERE id=?", result, run); return out;
  }); }
}

// Structural CLI receipt check plus exact plan and digest pin. This does not
// independently attest that the CLI executed or that external data is truthful.
export function verifyInspect(plan: Plan, output: any): boolean {
  return plan.plan.provider === 'local:manifest@1' && output?.schemaVersion === 1 && output.status === 'ok' && output.digest === plan.digest && json(output.plan) === json(plan.plan) && output.result?.executedConfig === false && json(output.grants) === json(['read:manifest']);
}
