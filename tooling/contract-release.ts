/** Local contract release authoring and offline resolution. Run with Bun. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { strictJson } from '../crates/loop-cli/host-tools/protocol';
import { author, readBounded, restore, scaffold, tools, writeTree } from './contract-release/author';
import { canonical, decodeRelease, MAX_BUNDLE, MAX_PIN, type ReleasePin, requireThat, sha, utf8 } from './contract-release/schema';
import { exportRelease, importRelease, resolveExact } from './contract-release/store';
import { compareContracts } from './contract-release/surface';
import { adapterReview } from './contract-release/selection.mjs';

const example = resolve(import.meta.dir, '../examples/contract-author');
const readPin = (path: string): ReleasePin => strictJson(utf8(readBounded(path, MAX_PIN)));
const summary = ({ files, resolved, ...rest }: Awaited<ReturnType<typeof resolveExact>>) =>
  ({ ...rest, files: Object.keys(files).sort() });

function bundle(directory: string, bytes: Uint8Array, pin: ReleasePin) {
  writeTree(directory, { 'release.json': utf8(bytes), 'pin.json': canonical(pin) + '\n' });
  return pin;
}

export async function comparePins(store: string, before: ReleasePin, after: ReleasePin) {
  const a = await resolveExact(store, before), b = await resolveExact(store, after);
  const difference = compareContracts(a.resolved, b.resolved);
  const adapter = sha(readFileSync(join(example, 'provider.mjs')));
  const sample = a.world === 'sample:palette/client@1.0.0' && b.world === 'sample:palette/client@2.0.0'
    && a.profile === 'sync-resource@1' && b.profile === a.profile;
  return { before, after, ...difference, sourceChanged: a.source !== b.source,
    profileChanged: a.profile !== b.profile, dependenciesChanged: canonical(a.dependencies) !== canonical(b.dependencies),
    bindingsChanged: a.bindings !== b.bindings, generatorsChanged: canonical(a.generators) !== canonical(b.generators),
    effectsChanged: a.files['effects.md'] !== b.files['effects.md'],
    vectorsChanged: a.files['vectors.json'] !== b.files['vectors.json'],
    ...(sample ? { adapter, review: adapterReview(before, after, adapter) } : {}) };
}

export async function testClients(store: string, before: ReleasePin, after: ReleasePin, approval: string) {
  const diff = await comparePins(store, before, after);
  requireThat(diff.review && approval === diff.review, 'E_CONTRACT_REVIEW: inspect the sample adapter and both pins');
  const directory = mkdtempSync(join(tmpdir(), 'loop-contract-clients-'));
  try {
    const prepare = async (pin: ReleasePin) => {
      const root = join(directory, pin.release.slice(7));
      restore(root, await resolveExact(store, pin));
      // Never compile unverified generated sources imported from a store.
      const rebuilt = await author(root, 'pack');
      requireThat(rebuilt.pin.release === pin.release, 'E_CONTRACT_STALE_BINDINGS');
      return { root, pin };
    };
    const input = { directory, tools: tools(), v1: await prepare(before), v2: await prepare(after), review: approval };
    const result = execFileSync('node', [join(example, 'run.mjs')], {
      input: JSON.stringify(input), encoding: 'utf8', timeout: 120_000, maxBuffer: MAX_BUNDLE,
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    return JSON.parse(result);
  } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 3 }); }
}

async function main([command, ...args]: string[]) {
  const [root, first, second, approval] = args;
  if (command === 'init' && args.length === 1) {
    scaffold(root);
    return { created: root };
  }
  if ((command === 'lint' || command === 'generate') && args.length === 1) {
    const { pin, bytes } = await author(root, command);
    return summary(decodeRelease(bytes, pin));
  }
  if (command === 'pack' && args.length === 2) {
    const { pin, bytes } = await author(root, 'pack');
    return bundle(first, bytes, pin);
  }
  if (command === 'import' && args.length === 3) {
    const pin = readPin(first);
    await importRelease(root, readBounded(second), pin);
    return pin;
  }
  if (command === 'resolve' && args.length === 2) return summary(await resolveExact(root, readPin(first)));
  if (command === 'restore' && args.length === 3) {
    const pin = readPin(first);
    restore(second, await resolveExact(root, pin));
    return pin;
  }
  if (command === 'export' && args.length === 3) {
    const pin = readPin(first);
    return bundle(second, await exportRelease(root, pin), pin);
  }
  if (command === 'diff' && args.length === 3) return comparePins(root, readPin(first), readPin(second));
  if (command === 'test' && args.length === 4) return testClients(root, readPin(first), readPin(second), approval);
  throw Error('Expected init|lint|generate DIR, pack DIR OUT, import STORE PIN RECORD, resolve STORE PIN, ' +
    'export|restore STORE PIN OUT, diff STORE OLD NEW or test STORE OLD NEW REVIEW');
}

if (import.meta.main) {
  try { console.log(JSON.stringify(await main(process.argv.slice(2)))); }
  catch (error) { console.error(error instanceof Error ? error.message : 'Contract command failed'); process.exitCode = 1; }
}
