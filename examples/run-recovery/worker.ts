// Process fixture. Block after the durable upload, before attempting publication.
import { readSync, writeSync } from 'node:fs';
import { Runs } from './runs.js';

const [, , path, id] = Bun.argv;
const scope = { account: 'a', environment: 'dev', project: 'p' };
const runs = new Runs(path, () => 1000);
try {
  const lease = runs.claim(id, 'first');
  const { source } = runs.inspect(scope, id).request;
  runs.upload(lease, new TextEncoder().encode(source.toUpperCase()));
  // Only the test harness receives this private lease, to simulate late delivery.
  writeSync(1, JSON.stringify(lease) + '\n');
  if (readSync(0, Buffer.alloc(1), 0, 1, null) !== 1) throw new Error('lost test harness');
  try {
    runs.complete(lease);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'lease lost' ||
        runs.inspect(scope, id).status !== 'cancelled') throw error;
    process.exitCode = 2;
  }
} finally {
  runs.close();
}
