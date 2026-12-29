/** Opt-in author journey with actual pinned generators and ephemeral stores.
 * Run from the checkout with the documented tools. No network or publication. */
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { comparePins, testClients } from '../contract-release.ts';
import { author, restore, scaffold } from './author';
import { decodeRelease, sha } from './schema';
import { adapterReview, selectBinding } from './selection.mjs';
import { exportRelease, importRelease, resolveExact } from './store';

const root = mkdtempSync(join(tmpdir(), 'loop-wit-author-'));
const studio = join(root, 'studio'), offline = join(root, 'offline');
try {
  const v1 = join(root, 'first'), v2 = join(root, 'second');
  scaffold(v1);
  scaffold(v2);
  const swapped = join(root, 'swapped');
  scaffold(swapped);
  const identity = join(swapped, 'wit/deps/identity/identity.wit');
  const library = readFileSync(identity, 'utf8');
  mkdirSync(join(swapped, 'wit/deps/other'));
  writeFileSync(join(swapped, 'wit/deps/other/other.wit'), library);
  writeFileSync(identity, library.replace('sample:identity', 'sample:other'));
  await assert.rejects(author(swapped, 'lint'), /E_CONTRACT_DEPENDENCY: expected .+ in wit\/deps/);
  const file = join(v2, 'wit/palette.wit');
  writeFileSync(file, readFileSync(file, 'utf8')
    .replace('palette@1.0.0', 'palette@2.0.0')
    .replace('borrow<swatch>', 'own<swatch>')
    .replace('V1 callers retain the swatch and drop it after the final read.', 'V2 consumes the swatch on every read.'));
  writeFileSync(join(v2, 'effects.md'), 'The host checks key 42 on open and read. Every read consumes and drops the handle, even on failure. No other effects.\n');
  writeFileSync(join(v2, 'vectors.json'), '{"version":1,"cases":[{"input":42,"expected":42}]}\n');

  const first = await author(v1, 'lint');
  assert.deepEqual((await author(v1, 'generate')).pin, first.pin);
  const old = await author(v1, 'pack');
  assert.equal(old.pin.release, first.pin.release);
  await importRelease(studio, old.bytes, old.pin);
  const original = await resolveExact(studio, old.pin);

  const binding = join(v1, 'generated/typescript/client.d.ts');
  appendFileSync(binding, '\n// stale');
  await assert.rejects(author(v1, 'pack'), /E_CONTRACT_STALE_BINDINGS/);
  writeFileSync(binding, original.files['generated/typescript/client.d.ts']);
  // This type of edit can leave generated declarations byte-identical.
  appendFileSync(join(v1, 'wit/palette.wit'), '\n// author revision');
  await assert.rejects(author(v1, 'pack'), /E_CONTRACT_STALE_BINDINGS/);
  appendFileSync(join(v1, 'wit/deps/identity/identity.wit'), '\n// modified dependency');
  await assert.rejects(author(v1, 'pack'), /E_CONTRACT_DEPENDENCY/);

  await author(v2, 'generate');
  const next = await author(v2, 'pack');
  await importRelease(studio, next.bytes, next.pin);
  const diff = await comparePins(studio, old.pin, next.pin);
  assert.deepEqual(diff.affectedImporters, [old.pin.world]);
  assert.deepEqual(diff.ownershipChanges, [{ path: 'sample:palette/colors.value.param.s', from: 'borrow', to: 'own' }]);
  assert(diff.changed && diff.sourceChanged && diff.bindingsChanged && diff.effectsChanged);
  assert.equal(diff.dependenciesChanged, false);
  assert.deepEqual(await resolveExact(studio, old.pin), original);

  // Transport both closures, new first. The old consumer must not substitute it.
  const exported = await exportRelease(studio, next.pin);
  await importRelease(offline, exported, next.pin);
  await assert.rejects(resolveExact(offline, old.pin));
  await assert.rejects(importRelease(offline, exported, old.pin), /E_CONTRACT_DIGEST/);
  await importRelease(offline, await exportRelease(studio, old.pin), old.pin);
  rmSync(studio, { recursive: true });
  rmSync(v1, { recursive: true });
  rmSync(v2, { recursive: true });
  const copy = join(root, 'restored');
  restore(copy, await resolveExact(offline, old.pin));
  assert.equal((await author(copy, 'pack')).pin.release, old.pin.release);
  assert.deepEqual(await resolveExact(offline, next.pin), decodeRelease(next.bytes, next.pin));

  // This decision is confined to the known fixture. User projects supply their
  // own separate review and trust policy. Never approve code from a release.
  const adapter = 'sha256:c99e7b6c1280f83c4fd8504d93e974de91d6f7f8d4f873d9d30ae0aa25d94689';
  assert.equal(diff.adapter, adapter);
  const review = adapterReview(old.pin, next.pin, adapter);
  assert.throws(() => selectBinding(old.pin, next.pin, sha('tamper'), review), /E_CONTRACT_SKEW/);
  assert.throws(() => selectBinding(next.pin, old.pin, adapter, review), /E_CONTRACT_SKEW/);
  await assert.rejects(testClients(offline, old.pin, next.pin, sha('other')), /E_CONTRACT_REVIEW/);
  const runtime = await testClients(offline, old.pin, next.pin, review);
  console.log(JSON.stringify({ diff, runtime }));
} finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
