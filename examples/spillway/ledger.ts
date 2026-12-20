import { Database } from 'bun:sqlite';
import { closeSync, existsSync, openSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { compare, hash, reference, validate, type Boundary, type Flow, type Rules } from './rules.js';
import { initial, restore, stepUnder, MAX_EDITS, type Action, type State } from './basin.js';

export type Head = {
  world: string;
  generation: number;
  revision: number;
  state: State;
  digest: string;
  rules: Rules;
};
export type Principal = { world: string; generation: number; role: 'bank' | 'quay' | 'watch' };
export type Operation = { id: string; base: number; rules: Rules; action: Action };
export type Receipt = {
  world: string;
  generation: number;
  revision: number;
  principal: Principal['role'];
  id: string;
  stateDigest: string;
  requestDigest: string;
  tickUs: number;
};
type Meta = {
  history: string;
  policy: string;
  world: string;
  generation: number;
  revision: number;
  state: string;
  digest: string;
};
type Row = {
  revision: number;
  principal: string;
  id: string;
  request: string;
  request_digest: string;
  state: string;
  state_digest: string;
  generation: number;
  tick_us: number;
};
const fail = (code: string): never => {
  throw new Error(code);
};
const integer = (n: unknown, min = 0): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= min && !Object.is(n, -0);
const hex = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
function exact(v: unknown, keys: string[]): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return false;
  const own = Reflect.ownKeys(v);
  return (
    own.length === keys.length &&
    keys.every((k) => {
      const d = Object.getOwnPropertyDescriptor(v, k);
      return !!d && 'value' in d;
    })
  );
}
function operation(value: unknown): Operation {
  if (
    !exact(value, ['id', 'base', 'rules', 'action']) ||
    !hex(value.id) ||
    !integer(value.base) ||
    (value.rules !== 1 && value.rules !== 2)
  )
    return fail('E_BAD_REQUEST');
  const a = value.action;
  if (!a || typeof a !== 'object') return fail('E_BAD_REQUEST');
  const k = Object.getOwnPropertyDescriptor(a, 'kind')?.value;
  if (k === 'flow') {
    if (!exact(a, ['kind'])) return fail('E_BAD_REQUEST');
    return { id: value.id, base: value.base, rules: value.rules, action: { kind: 'flow' } };
  }
  if ((k !== 'dig' && k !== 'fill') || !exact(a, ['kind', 'slot']) || !integer(a.slot) || a.slot > 63)
    return fail('E_BAD_REQUEST');
  return { id: value.id, base: value.base, rules: value.rules, action: { kind: k, slot: a.slot } };
}
function authority(value: unknown): Principal {
  if (
    !exact(value, ['world', 'generation', 'role']) ||
    !hex(value.world) ||
    !integer(value.generation, 1) ||
    (value.role !== 'bank' && value.role !== 'quay' && value.role !== 'watch')
  )
    return fail('E_BAD_REQUEST');
  return { world: value.world, generation: value.generation, role: value.role };
}
const serialize = (s: State) => JSON.stringify(restore(s));
function receipt(world: string, row: Row): Receipt {
  return {
    world,
    generation: row.generation,
    revision: row.revision,
    principal: row.principal as Receipt['principal'],
    id: row.id,
    stateDigest: row.state_digest,
    requestDigest: row.request_digest,
    tickUs: row.tick_us,
  };
}

/** Single-host ledger. Each instance owns one generation; close releases its SQLite handle. */
export class Ledger {
  private db!: Database;
  private world!: string;
  private generation!: number;
  private closed = false;
  private flow = reference(1);
  private verifiedVersion!: number;
  private dataVersion() {
    return (this.db.query('PRAGMA data_version').get() as { data_version: number }).data_version;
  }

  // A read-only prediction cannot change ownership. The transaction in the
  // constructor checks the entire boundary again before advancing a generation.
  static preview(path: string, proposed: Flow) {
    const db = new Database(path, { readonly: true, strict: true });
    try {
      const row = db.query('SELECT world,generation,revision,state,digest,policy FROM meta').get() as Meta & {
        policy: string;
      };
      if (!row || hash(row.state) !== row.digest) fail('E_CORRUPT');
      const { world, generation, revision, digest } = row;
      const from = validate(JSON.parse(row.policy)).rules;
      return compare(
        { world, generation, revision, digest, from },
        restore(JSON.parse(row.state)),
        validate(proposed),
      );
    } finally {
      db.close();
    }
  }

  /** Local recovery hint only. Does not grant authority, replay or advance a generation. */
  static inspect(path: string) {
    const db = new Database(path, { readonly: true, strict: true });
    try {
      const rows = db.query('SELECT world,generation,revision FROM meta LIMIT 2').all() as Pick<
        Meta,
        'world' | 'generation' | 'revision'
      >[];
      const row = rows[0];
      if (
        rows.length !== 1 ||
        !row ||
        !hex(row.world) ||
        !integer(row.generation, 1) ||
        !integer(row.revision) ||
        row.revision > MAX_EDITS
      )
        return fail('E_CORRUPT');
      return row;
    } finally {
      db.close();
    }
  }

  constructor(path: string, expectedGeneration: number, expectedWorld?: string, boundary?: Boundary) {
    if (boundary && (!expectedGeneration || !expectedWorld)) fail('E_FENCED');
    if (
      typeof path !== 'string' ||
      !path ||
      path === ':memory:' ||
      !integer(expectedGeneration) ||
      (expectedWorld !== undefined && !hex(expectedWorld))
    )
      fail('E_BAD_REQUEST');
    let created = false;
    if (expectedGeneration === 0) {
      try {
        const fd = openSync(path, 'wx');
        closeSync(fd);
        created = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    } else if (!existsSync(path)) fail('E_FENCED');
    try {
      this.db = new Database(path, { create: false, strict: true });
    } catch {
      return fail('E_CORRUPT');
    }
    try {
      this.db.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      this.tx(() => {
        if (created) {
          if (expectedGeneration !== 0) fail('E_FENCED');
          const world = expectedWorld ?? randomBytes(16).toString('hex');
          const state = serialize(initial());
          this.db.exec(
            'CREATE TABLE meta (world TEXT NOT NULL, generation INTEGER NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL, digest TEXT NOT NULL, policy TEXT NOT NULL, history TEXT NOT NULL); CREATE TABLE transitions (generation INTEGER PRIMARY KEY, boundary TEXT NOT NULL); CREATE TABLE ops (revision INTEGER PRIMARY KEY, principal TEXT NOT NULL, id TEXT NOT NULL, request TEXT NOT NULL, request_digest TEXT NOT NULL, state TEXT NOT NULL, state_digest TEXT NOT NULL, generation INTEGER NOT NULL, tick_us INTEGER NOT NULL, UNIQUE(principal,id));',
          );
          this.db
            .query('INSERT INTO meta VALUES (?,1,0,?,?,?,?)')
            .run(world, state, hash(state), JSON.stringify(this.flow), hash(world));
          this.world = world;
          this.generation = 1;
        } else {
          const meta = this.verify();
          if (
            expectedGeneration !== meta.generation ||
            (expectedWorld !== undefined && expectedWorld !== meta.world) ||
            meta.generation === Number.MAX_SAFE_INTEGER
          )
            fail('E_FENCED');
          if (boundary) {
            if (
              boundary.world !== meta.world ||
              boundary.generation !== meta.generation ||
              boundary.revision !== meta.revision ||
              boundary.digest !== meta.digest ||
              boundary.from !== this.flow.rules
            )
              fail('E_FENCED');
            const flow = validate(boundary.flow);
            if (
              flow.rules === this.flow.rules ||
              !exact(boundary, ['world', 'generation', 'revision', 'digest', 'from', 'flow'])
            )
              fail('E_FLOW');
            const count = this.db.query('SELECT COUNT(*) AS n FROM transitions').get() as { n: number };
            if (count.n >= 64) fail('E_CAPACITY');
            const { world, generation, revision, digest } = meta;
            const accepted: Boundary = { world, generation, revision, digest, from: this.flow.rules, flow };
            this.db
              .query('INSERT INTO transitions VALUES (?,?)')
              .run(meta.generation + 1, JSON.stringify(accepted));
            this.db
              .query('UPDATE meta SET policy=?,history=?')
              .run(JSON.stringify(flow), hash(meta.history + JSON.stringify(accepted)));
            this.flow = flow;
          }
          const result = this.db
            .query('UPDATE meta SET generation = generation + 1 WHERE world = ? AND generation = ?')
            .run(meta.world, expectedGeneration);
          if (result.changes !== 1) fail('E_FENCED');
          this.world = meta.world;
          this.generation = meta.generation + 1;
        }
        // Capture inside the writer lock. Commits on this connection do not
        // change data_version. Another writer must take a new generation.
        this.verifiedVersion = this.dataVersion();
      });
    } catch (e) {
      this.db.close();
      if (e instanceof Error && ['E_FENCED', 'E_BUSY', 'E_FLOW', 'E_CAPACITY'].includes(e.message)) throw e;
      fail('E_CORRUPT');
    }
  }
  private tx<T>(fn: () => T): T {
    if (this.closed) return fail('E_CLOSED');
    let begun = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      begun = true;
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      if (begun) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* preserve original failure */
        }
      }
      if (
        (e as { code?: string }).code === 'SQLITE_BUSY' ||
        (e as { code?: string }).code === 'SQLITE_LOCKED'
      )
        return fail('E_BUSY');
      throw e;
    }
  }
  private meta(): Meta {
    const rows = this.db
      .query('SELECT world,generation,revision,state,digest,policy,history FROM meta LIMIT 2')
      .all() as Meta[];
    if (rows.length !== 1) return fail('E_CORRUPT');
    return rows[0]!;
  }
  private verify(): Meta {
    const check = this.db.query('PRAGMA integrity_check').all() as Record<string, unknown>[];
    if (check.length !== 1 || Object.values(check[0]!)[0] !== 'ok') fail('E_CORRUPT');
    const m = this.meta();
    if (
      !hex(m.world) ||
      !integer(m.generation, 1) ||
      !integer(m.revision) ||
      m.revision > MAX_EDITS ||
      typeof m.state !== 'string' ||
      typeof m.digest !== 'string'
    )
      fail('E_CORRUPT');
    const rows = this.db
      .query(
        'SELECT revision,principal,id,request,request_digest,state,state_digest,generation,tick_us FROM ops ORDER BY revision LIMIT 4097',
      )
      .all() as Row[];
    if (rows.length !== m.revision) fail('E_CORRUPT');
    let state = initial(),
      lastGeneration = 1;
    const changes = this.db
      .query('SELECT generation,boundary FROM transitions ORDER BY generation LIMIT 65')
      .all() as { generation: number; boundary: string }[];
    if (changes.length > 64) fail('E_CORRUPT');
    // Detect accidental loss/reordering, including an upgrade and rollback
    // with no intervening edit. Not authentication against a database writer.
    let active = reference(1),
      cursor = 0,
      history = hash(m.world);
    const advance = (generation: number, revision: number) => {
      while (cursor < changes.length && changes[cursor]!.generation <= generation) {
        const item = changes[cursor++]!;
        const b = JSON.parse(item.boundary) as Boundary;
        if (
          !integer(item.generation, 2) ||
          b.generation !== item.generation - 1 ||
          b.world !== m.world ||
          b.revision !== revision ||
          b.digest !== hash(serialize(state)) ||
          b.from !== active.rules ||
          Object.keys(b).length !== 6
        )
          fail('E_CORRUPT');
        history = hash(history + item.boundary);
        active = validate(b.flow);
        if (b.from === active.rules) fail('E_CORRUPT');
      }
    };
    const seen = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      if (
        r.revision !== i + 1 ||
        (r.principal !== 'bank' && r.principal !== 'quay') ||
        !hex(r.id) ||
        !integer(r.generation, 1) ||
        r.generation < lastGeneration ||
        r.generation > m.generation ||
        !integer(r.tick_us) ||
        typeof r.request !== 'string'
      )
        fail('E_CORRUPT');
      const key = r.principal + r.id;
      if (seen.has(key)) fail('E_CORRUPT');
      seen.add(key);
      lastGeneration = r.generation;
      const op = operation(JSON.parse(r.request));
      if (
        JSON.stringify(op) !== r.request ||
        op.id !== r.id ||
        op.base !== i ||
        hash(r.request) !== r.request_digest
      )
        fail('E_CORRUPT');
      advance(r.generation, i);
      history = hash(
        history + JSON.stringify([r.generation, r.principal, r.request_digest, r.state_digest, r.tick_us]),
      );
      if (op.rules !== active.rules) fail('E_CORRUPT');
      state = stepUnder(state, op.action, active.table);
      if (serialize(state) !== r.state || hash(r.state) !== r.state_digest) fail('E_CORRUPT');
    }
    advance(m.generation, m.revision);
    if (history !== m.history || cursor !== changes.length || m.policy !== JSON.stringify(active))
      fail('E_CORRUPT');
    this.flow = active;
    if (serialize(state) !== m.state || hash(m.state) !== m.digest) fail('E_CORRUPT');
    return m;
  }
  private current(): Meta {
    const m = this.meta();
    if (m.world !== this.world || m.generation !== this.generation) fail('E_FENCED');
    if (
      this.dataVersion() !== this.verifiedVersion ||
      hash(m.state) !== m.digest ||
      m.policy !== JSON.stringify(this.flow)
    )
      fail('E_CORRUPT');
    return m;
  }
  private authorize(p: Principal, m: Meta): void {
    if (p.world !== m.world || p.generation !== m.generation) fail('E_FENCED');
  }
  head(): Head {
    return this.tx(() => {
      const m = this.current();
      return {
        world: m.world,
        generation: m.generation,
        revision: m.revision,
        state: restore(JSON.parse(m.state)),
        digest: m.digest,
        rules: this.flow.rules,
      };
    });
  }
  lookup(principal: Principal, id: string): Receipt | null {
    const p = authority(principal);
    if (!hex(id)) fail('E_BAD_REQUEST');
    return this.tx(() => {
      const m = this.current();
      this.authorize(p, m);
      const row = this.db
        .query('SELECT * FROM ops WHERE principal = ? AND id = ?')
        .get(p.role, id) as Row | null;
      return row ? receipt(m.world, row) : null;
    });
  }
  apply(principal: Principal, input: Operation): Receipt {
    const p = authority(principal),
      op = operation(input),
      request = JSON.stringify(op),
      requestDigest = hash(request);
    return this.tx(() => {
      const m = this.current();
      this.authorize(p, m);
      if (p.role === 'watch') fail('E_FORBIDDEN');
      const old = this.db
        .query('SELECT * FROM ops WHERE principal = ? AND id = ?')
        .get(p.role, op.id) as Row | null;
      if (old) {
        if (old.request !== request) fail('E_ID_CONFLICT');
        return receipt(m.world, old);
      }
      if (op.rules !== this.flow.rules) fail('E_RULES');
      if (op.base !== m.revision) fail('E_STALE');
      if (m.revision >= MAX_EDITS) fail('E_CAPACITY');
      const start = performance.now();
      let state: State;
      try {
        state = stepUnder(restore(JSON.parse(m.state)), op.action, this.flow.table);
      } catch {
        return fail('E_BAD_REQUEST');
      }
      const tickUs = Math.max(0, Math.round((performance.now() - start) * 1000));
      const serialized = serialize(state),
        digest = hash(serialized),
        revision = m.revision + 1;
      this.db
        .query('INSERT INTO ops VALUES (?,?,?,?,?,?,?,?,?)')
        .run(revision, p.role, op.id, request, requestDigest, serialized, digest, m.generation, tickUs);
      const history = hash(m.history + JSON.stringify([m.generation, p.role, requestDigest, digest, tickUs]));
      this.db
        .query('UPDATE meta SET revision=?,state=?,digest=?,history=?')
        .run(revision, serialized, digest, history);
      return {
        world: m.world,
        generation: m.generation,
        revision,
        principal: p.role,
        id: op.id,
        stateDigest: digest,
        requestDigest,
        tickUs,
      };
    });
  }
  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}
