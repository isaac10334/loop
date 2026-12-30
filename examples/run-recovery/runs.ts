import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';

type Scope = { account: string; environment: string; project: string };
type Request = Scope & { key: string; source: string; recipe: 'uppercase-v1' | 'uppercase-and-write-v1' | 'wat-v1' };
export type Lease = { id: string; epoch: number; token: string };
type Status = 'queued' | 'running' | 'reconciling' | 'failed' | 'cancelled' | 'succeeded';
type Attempt = {
  epoch: number;
  worker: string;
  started: number;
  heartbeat: number;
  expires: number;
  outcome: Exclude<Status, 'queued'> | 'expired';
};
type Run = {
  id: string;
  request: Request;
  limits: typeof limits;
  queued: number;
  cancelledAt?: number;
  status: Status;
  attempts: Attempt[];
  token?: string;
  cancelRequested?: boolean;
  receipt?: string;
};
const limits = { leaseMs: 1000, maxRunMs: 10000, maxBytes: 4096, maxAttempts: 3 };
type WatProfile = Readonly<{ source: string; artifactDigest: string }>;
const scopeKey = ({ account, environment, project }: Scope) => JSON.stringify([account, environment, project]);

// Trusted, local scheduler. Only the host opens the database and supplies the
// clock and caller scope. Neither a run ID nor a status snapshot is a lease.
export class Runs {
  private readonly db: Database;

  constructor(path: string, private readonly now: () => number = Date.now, private readonly wat?: WatProfile) {
    this.db = new Database(path, { strict: true });
    try {
      this.db.exec(`
        PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, submission TEXT UNIQUE, state TEXT);
        CREATE TABLE IF NOT EXISTS uploads(id TEXT, epoch INTEGER, bytes BLOB, PRIMARY KEY(id,epoch));
        CREATE TABLE IF NOT EXISTS results(id TEXT PRIMARY KEY, epoch INTEGER, bytes BLOB);
        CREATE TABLE IF NOT EXISTS usage(id TEXT PRIMARY KEY, bytes INTEGER);
      `);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  find(scope: Scope, key: string) {
    const submission = JSON.stringify([scopeKey(scope), key]);
    return this.db.query<{ id: string }, [string]>('SELECT id FROM runs WHERE submission=?').get(submission)?.id;
  }

  submit({ account, environment, project, key, source, recipe }: Request) {
    const request = { account, environment, project, key, source, recipe };
    if (![account, environment, project, key].every(validName) ||
        typeof source !== 'string' || Buffer.byteLength(source) > limits.maxBytes ||
        (recipe === 'wat-v1' ? source !== this.wat?.source :
          !['uppercase-v1', 'uppercase-and-write-v1'].includes(recipe) ||
          Buffer.byteLength(source.toUpperCase()) > limits.maxBytes)) throw new Error('invalid request or byte limit');
    const submission = JSON.stringify([scopeKey(request), key]);
    return this.db.transaction(() => {
      const row = this.db.query<{ state: string }, [string]>('SELECT state FROM runs WHERE submission=?').get(submission);
      if (row) {
        const prior: Run = JSON.parse(row.state);
        if (JSON.stringify(prior.request) !== JSON.stringify(request)) throw new Error('request conflict');
        return prior.id;
      }
      // The queued row is itself the durable work item.
      const run: Run = { id: randomUUID(), request, limits, queued: this.now(), status: 'queued', attempts: [] };
      this.db.run('INSERT INTO runs VALUES(?,?,?)', [run.id, submission, JSON.stringify(run)]);
      return run.id;
    }).immediate();
  }

  private read(id: string): Run {
    const row = this.db.query<{ state: string }, [string]>('SELECT state FROM runs WHERE id=?').get(id);
    const run: Run | null = row && JSON.parse(row.state);
    if (!run) throw new Error('run unavailable');
    return run;
  }

  inspect(scope: Scope, id: string) {
    const { token: _, ...run } = this.read(id);
    if (scopeKey(scope) !== scopeKey(run.request)) throw new Error('run unavailable');
    const result = run.status === 'succeeded'
      ? this.db.query<{ bytes: Uint8Array }, [string]>('SELECT bytes FROM results WHERE id=?').get(id)!.bytes
      : null;
    const queueEnd = run.attempts[0]?.started ?? run.cancelledAt ?? this.now();
    if (result && !this.matches(run.request, result)) throw new Error('corrupt result');
    const usage = result
      ? this.db.query<{ count: number }, [string]>('SELECT count(*) AS count FROM usage WHERE id=?').get(id)!.count
      : 0;
    return { ...run, queueMs: queueEnd - run.queued, result, usage };
  }

  private update<T>(id: string, change: (run: Run, now: number) => T) {
    // Take the writer lock before sampling time or checking a fence.
    return this.db.transaction(() => {
      const run = this.read(id);
      const value = change(run, this.now());
      this.db.run('UPDATE runs SET state=? WHERE id=?', [JSON.stringify(run), id]);
      return value;
    }).immediate();
  }

  claim(id: string, worker: string): Lease {
    if (!validName(worker)) throw new Error('invalid worker');
    const lease = this.update(id, (run, now) => {
      const last = run.attempts.at(-1);
      if (run.status === 'running' && last && now >= last.expires) {
        last.outcome = 'expired';
        delete run.token;
      } else if (run.status !== 'queued') throw new Error('not claimable');
      const deadline = (run.attempts[0]?.started ?? now) + run.limits.maxRunMs;
      if (now >= deadline || run.attempts.length >= run.limits.maxAttempts) {
        run.status = 'failed';
        return null;
      }
      const epoch = run.attempts.length + 1;
      const expires = Math.min(deadline, now + run.limits.leaseMs);
      run.attempts.push({ epoch, worker, started: now, heartbeat: now, expires, outcome: 'running' });
      run.status = 'running';
      run.token = randomUUID();
      return { id, epoch, token: run.token };
    });
    if (!lease) throw new Error('run limit reached');
    return lease;
  }

  private leased<T>({ id, epoch, token }: Lease, change: (run: Run, attempt: Attempt, now: number) => T) {
    return this.update(id, (run, now) => {
      const attempt = run.attempts.at(-1);
      if (run.status !== 'running' || !attempt || attempt.epoch !== epoch ||
          run.token !== token || now >= attempt.expires) throw new Error('lease lost');
      return change(run, attempt, now);
    });
  }

  heartbeat(lease: Lease) {
    this.leased(lease, (run, attempt, now) => {
      attempt.heartbeat = now;
      attempt.expires = Math.min(now + run.limits.leaseMs, run.attempts[0].started + run.limits.maxRunMs);
    });
  }

  // Only the trusted host may supply a build profile. Never accept a digest
  // chosen by the worker as proof of its own upload.
  private matches(request: Request, bytes: Uint8Array) {
    if (request.recipe === 'wat-v1') {
      return !!this.wat && request.source === this.wat.source &&
        createHash('sha256').update(bytes).digest('hex') === this.wat.artifactDigest;
    }
    return Buffer.from(request.source.toUpperCase()).equals(bytes);
  }

  upload(lease: Lease, bytes: Uint8Array) {
    this.leased(lease, (run, attempt) => {
      if (bytes.byteLength > run.limits.maxBytes || !this.matches(run.request, bytes))
        throw new Error('output mismatch');
      this.db.run('INSERT INTO uploads VALUES(?,?,?)', [run.id, attempt.epoch, bytes]);
    });
  }

  private uploaded(run: Run, attempt: Attempt) {
    const row = this.db.query<{ bytes: Uint8Array }, [string, number]>(
      'SELECT bytes FROM uploads WHERE id=? AND epoch=?'
    ).get(run.id, attempt.epoch);
    if (!row || !this.matches(run.request, row.bytes)) throw new Error('missing or corrupt upload');
    return row.bytes;
  }

  private accept(run: Run, attempt: Attempt) {
    const bytes = this.uploaded(run, attempt);
    this.db.run('INSERT INTO results VALUES(?,?,?)', [run.id, attempt.epoch, bytes]);
    this.db.run('INSERT INTO usage VALUES(?,?)', [run.id, bytes.byteLength]);
    run.status = attempt.outcome = 'succeeded';
    delete run.token;
  }

  complete(lease: Lease) {
    this.leased(lease, (run, attempt) => {
      if (run.request.recipe !== 'uppercase-v1' && run.request.recipe !== 'wat-v1') throw new Error('receipt required');
      this.accept(run, attempt);
    });
  }

  cancel(scope: Scope, id: string) {
    this.update(id, (run, now) => {
      if (scopeKey(scope) !== scopeKey(run.request)) throw new Error('run unavailable');
      if (run.status === 'reconciling') run.cancelRequested = true;
      if (run.status !== 'queued' && run.status !== 'running') return;
      run.cancelledAt = now;
      run.status = 'cancelled';
      const last = run.attempts.at(-1);
      if (last) last.outcome = 'cancelled';
      delete run.token;
    });
  }

  // Commit the one dispatch intent before crossing the adapter boundary.
  // A crash even *before* delivery now needs lookup, never a second dispatch.
  dispatch(lease: Lease, write: (id: string, bytes: Uint8Array) => void) {
    const bytes = this.leased(lease, (run, attempt) => {
      if (run.request.recipe !== 'uppercase-and-write-v1') throw new Error('write not reviewed');
      run.status = attempt.outcome = 'reconciling';
      delete run.token;
      return this.uploaded(run, attempt);
    });
    write(lease.id, bytes);
  }

  reconcile(id: string, lookup: (id: string) => { id: string; bytes: Uint8Array; receipt: string } | null) {
    if (this.read(id).status !== 'reconciling') throw new Error('no pending write');
    const record = lookup(id);
    if (!record) return;
    this.update(id, run => {
      if (run.status !== 'reconciling') throw new Error('no pending write');
      const attempt = run.attempts.at(-1)!;
      if (record.id !== id || !validName(record.receipt) || !this.matches(run.request, record.bytes))
        throw new Error('receipt mismatch');
      run.receipt = record.receipt;
      if (run.cancelRequested) run.status = attempt.outcome = 'cancelled';
      else this.accept(run, attempt);
    });
  }
}

function validName(value: string) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 128;
}
