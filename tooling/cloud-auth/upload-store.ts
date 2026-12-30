import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { RegistryIntent } from './contracts';
import { maxComponentBytes, RegistryError } from './private-registry';

export type Publish = Extract<RegistryIntent, { action: 'publish' }>;
export interface Chunk { offset: number; data: Uint8Array }
export const maxChunkBytes = 64 * 1024;

// Independent of JSON field order. Bind even same-byte forks to their exact parent.
function key(binding: string, intent: Publish) {
  const { name, version, world, digest, parent } = intent;
  return createHash('sha256').update(JSON.stringify([
    binding, name, version, world, digest, parent?.releaseId, parent?.digest,
  ])).digest('hex');
}

// Optional scratch state. Dropping this table loses only incomplete transfers.
function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS registry_uploads (
    actor TEXT NOT NULL, pin TEXT NOT NULL, started INTEGER NOT NULL,
    bytes BLOB NOT NULL CHECK(length(bytes) BETWEEN 1 AND ${maxComponentBytes}),
    PRIMARY KEY(actor, pin)
  )`);
}

export function clearUpload(db: Database, actor: string, binding: string, intent: Publish) {
  ensure(db);
  db.run('DELETE FROM registry_uploads WHERE actor=? AND pin=?', [actor, key(binding, intent)]);
}

/** Atomically append or acknowledge an identical retry. Reads and retries never extend the lifetime. */
export function upload(db: Database, actor: string, binding: string, intent: Publish, now: number, chunk?: Chunk): Buffer {
  if (chunk && (!Number.isSafeInteger(chunk.offset) || chunk.offset < 0 ||
    !chunk.data.length || chunk.data.length > maxChunkBytes ||
    chunk.offset + chunk.data.length > maxComponentBytes)) throw new RegistryError(400);
  const pin = key(binding, intent);
  return db.transaction(() => {
    ensure(db);
    db.run('DELETE FROM registry_uploads WHERE started <= ? OR started > ?', [now - 86_400_000, now]);
    const row = db.query<{ bytes: Uint8Array }, [string, string]>(
      'SELECT bytes FROM registry_uploads WHERE actor=? AND pin=?').get(actor, pin);
    const prefix = row ? Buffer.from(row.bytes) : Buffer.alloc(0);
    if (!chunk) return prefix;
    const { offset, data } = chunk;
    if (offset !== prefix.length) {
      if (prefix.subarray(offset, offset + data.length).equals(data)) return prefix;
      throw new RegistryError(409);
    }
    if (!row && db.query(`SELECT 1 WHERE (SELECT count(*) FROM registry_uploads WHERE actor=?) >= 3
      OR (SELECT count(*) FROM registry_uploads) >= 32`).get(actor)) throw new RegistryError(409);
    const bytes = Buffer.concat([prefix, data]);
    db.run(`INSERT INTO registry_uploads(actor,pin,started,bytes) VALUES(?,?,?,?)
      ON CONFLICT(actor,pin) DO UPDATE SET bytes=excluded.bytes`, [actor, pin, now, bytes]);
    return bytes;
  }).immediate();
}
