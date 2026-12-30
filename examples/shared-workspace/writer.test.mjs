import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { seed, Writer } from './writer.mjs';

const binary = process.env.LOOP_BINARY;
function fixture(t) {
  assert.ok(binary, 'Set LOOP_BINARY to a built Loop CLI');
  const dir = mkdtempSync(join(tmpdir(), 'loop-shared-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, 'project.db');
  seed(binary, store);
  return store;
}

test('one selected object, explicit review and durable request identity', t => {
  const store = fixture(t);
  assert.throws(() => new Writer(binary, store, 'secret'), /refused/);
  const writer = new Writer(binary, store, 'label');
  const base = writer.read();
  assert.deepEqual(base, { pin: base.pin, text: 'Original', epoch: 1 });
  const text = 'First\n✓';
  const first = writer.review(base.pin, text);
  const second = writer.review(base.pin, 'Competing');
  assert.deepEqual(writer.read(), base);
  const pin = writer.accept(first, 'first');
  assert.deepEqual(writer.read(), { pin, text, epoch: 1 });
  assert.throws(() => writer.review(base.pin, 'Offline'), /stale/);
  assert.throws(() => writer.accept(second, 'second'), /stale/);
  const next = writer.review(pin, 'Successor');
  assert.throws(() => writer.accept(next, 'first'), /refused/);
  const latest = writer.accept(next, 'next');
  const restarted = new Writer(binary, store, 'label');
  assert.equal(restarted.accept(first, 'first'), pin);
  assert.equal(restarted.read().pin, latest);
});

test('refuse unrelated saved reviews and projects with hidden consumers', t => {
  const store = fixture(t);
  const writer = new Writer(binary, store, 'label');
  const cli = (args, input) => JSON.parse(execFileSync(binary, ['workspace', ...args], {
    input: JSON.stringify(input), encoding: 'utf8', windowsHide: true,
  }));
  const decisions = ['decisions', '--store', store];
  const { snapshot, generation } = cli([...decisions, 'show']);
  const { proposal } = cli(['selection'], {
    format: 'loop-object-selection-v1', snapshot,
    operation: { op: 'propose', object: 'secret', source: 'Not authorized' },
  });
  const { review } = cli([...decisions, 'review', '--evidence', snapshot.policy],
    { op: 'preview', proposals: [proposal] });
  assert.throws(() => writer.accept(review, 'wrong-object'), /refused/);
  assert.equal(writer.read().pin, generation);

  snapshot.objects.secret.requires.label = snapshot.objects.label.contract;
  const other = store + '.other';
  cli(['decisions', '--store', other, 'init'], snapshot);
  assert.throws(() => new Writer(binary, other, 'label').read(), /refused/);
});
