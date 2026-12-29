import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const hash = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

export function mutate(query, field, change) {
  const doc = JSON.parse(query[field]);
  change(doc);
  const updated = JSON.stringify(doc);
  const pin = field === 'selection' ? 'revision' : field + 'Revision';
  return { ...query, [field]: updated, [pin]: hash(updated) };
}

export function withClock(bytes) {
  // Preserve the actual preview export. Add only an unreferenced import that
  // a translator may optimize away, and require denial before translation.
  const wat = execFileSync('wasm-tools', ['print'], { input: bytes, encoding: 'utf8', maxBuffer: 32 << 20 });
  const denied = execFileSync('wasm-tools', ['parse'], {
    input: wat.trimEnd().slice(0, -1) + '(import "clock" (func (result u64))))', maxBuffer: 8 << 20,
  });
  const world = data => execFileSync('wasm-tools', ['component', 'wit'], { input: data, encoding: 'utf8' }).replace(/\s+/g, ' ');
  assert.equal(world(denied).replace('import clock: func() -> u64; ', ''), world(bytes));
  return denied;
}
