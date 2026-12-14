// Node-only validation of the built workspace public root. No package manager.
import assert from 'node:assert/strict';
import { createSourceSnapshot, createChangeRequest } from '@loop-kit/workspace';

const file = 'a.ts';
const before = await createSourceSnapshot({ [file]: 'export {}' });
assert.equal(before.digest, 'sha256:6a5b7f1b2d89343ac4e1929d8cdae750bfbb4201567e0842c35b1bc5aa22d785');
const after = await createSourceSnapshot({ [file]: 'export const answer = 42;' });
assert.notEqual(before.digest, after.digest);
const change = await createChangeRequest(before, after, {
  repository: 'example/application', baseCommit: 'a'.repeat(40), files: { [file]: 'src/a.ts' },
});
assert.equal(change.changes.length, 1);
await assert.rejects(async () => createSourceSnapshot({ '../not-local.ts': '' }));
console.log(JSON.stringify({ version: process.version, digest: before.digest, changes: change.changes.length }));
