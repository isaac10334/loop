/** Current execution evidence is collected in-process or from fresh child output only. */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { packages, root } from './packages';
import { inspectContractDrift } from './contract-drift';
import { proveForegroundComponent } from './foreground-component-proof';

const hash = (file: string) => new Bun.CryptoHasher('sha256').update(readFileSync(file)).digest('hex');

async function capture(...cmd: string[]) {
  const child = Bun.spawn(cmd, { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' });
  const [out, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (status !== 0 || !out.trim()) throw Error('Missing or failed execution: ' + cmd.slice(1).join(' '));
  return out.trim();
}

export function checkSemanticArtifact() {
  const guest = join(root, 'contracts/document-tool/semantic-guest');
  const artifact = join(root, 'target/document-tool/loop_document_semantic_guest');
  const profile = JSON.parse(readFileSync(artifact + '.profile.json', 'utf8'));
  const digest = hash(artifact + '.wasm');
  assert.equal(profile.sha256, digest, 'Stale semantic artifact');
  const files = [...new Bun.Glob('**/*').scanSync({ cwd: guest, onlyFiles: true })]
    .map(file => file.replaceAll('\\', '/')).filter(file => !file.startsWith('target/'));
  files.push('../wit/document.wit');
  const sources = Object.fromEntries(files.map(file => [file, hash(join(guest, file))]));
  assert.deepEqual(profile.sourceFiles, sources, 'Rebuild the semantic guest from current sources');
  const wit = readFileSync(join(guest, 'wit/world.wit'), 'utf8');
  assert.match(wit, /^package loop:document-semantic@0\.1\.0;/m);
  assert.match(wit, /^world semantic-tool \{/m);
  return digest;
}

type Foreground = Awaited<ReturnType<typeof proveForegroundComponent>>;

export function checkExecutions(proof: Foreground) {
  const { firstArtifact: a, secondArtifact: b } = proof;
  for (const pin of [a, b]) assert.match(pin, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(a, b);
  assert.equal(proof.passed, true);
  assert.equal(proof.runtime, 'loop:cli/invoke-v1');
  assert.equal(proof.compilerCalls, 3);
  assert.equal(proof.failedBuildRetainedDraftAndActive, true);
  assert.equal(proof.restoredArtifact, a);
  assert.deepEqual(proof.executions, [
    { digest: a, result: 'first' }, { digest: b, result: 'second' },
    { digest: b, result: 'second' }, { digest: a, result: 'first' },
  ]);
}

export async function verifyRuntime(cli: string) {
  assert.deepEqual(inspectContractDrift(root).violations, []);
  const semanticSha256 = checkSemanticArtifact();
  const version = await capture(cli, '--version');
  assert.match(version, /^loop \d+\.\d+\.\d+\S*$/);
  const help = await capture(cli, 'plugin', '--help');
  for (const command of ['install', 'inspect', 'run']) assert.match(help, new RegExp('^ +' + command + ' +', 'm'));
  const binarySha256 = hash(cli);
  const foreground = await proveForegroundComponent(cli);
  checkExecutions(foreground);
  assert.equal(hash(cli), binarySha256);
  const browser = JSON.parse(await capture(process.execPath, 'tooling/host-browser/foreground-byte-proof.ts', '--browser-only'));
  checkExecutions(browser.foreground);
  assert.deepEqual(browser.foreground, foreground, 'Independent Chrome and CLI runs disagree');
  const vectors = join(root, 'conformance/semantic-document@0.1.0/vectors.json');
  const vectorIds = JSON.parse(readFileSync(vectors, 'utf8')).vectors.map((v: { id: string }) => v.id);
  assert.deepEqual(vectorIds, ['allow', 'deny', 'revoke', 'stale-generation']);
  const vectorsSha256 = hash(vectors);
  const output = await capture(process.execPath, 'tooling/host-browser/acceptance.ts', '--semantic-parity');
  const semantic = JSON.parse(output.split('\n').at(-1)!);
  assert.deepEqual(semantic, { profile: 'semantic-document@0.1.0', browserSha256: semanticSha256, nativeSha256: semanticSha256 });
  assert.equal(hash(vectors), vectorsSha256);
  const inventory = packages.map(({ name, version }) => ({ name, version }));
  assert.ok(inventory.some(pkg => pkg.name === '@loop-kit/component-polyengine'));
  return {
    format: 'loop-runtime-evidence-v1', recordedAt: new Date().toISOString(),
    cli: { version, binarySha256, helpCommands: ['install', 'inspect', 'run'] },
    publicManifests: inventory, registryAvailability: 'untested',
    foreground: { ...foreground, language: 'WAT', hosts: ['Wasmtime', 'Chrome'],
      browserResults: browser.browserResults, translatorBuildHash: browser.translatorBuildHash },
    semantic: { ...semantic, world: 'loop:document-semantic/semantic-tool@0.1.0', language: 'Rust',
      hosts: ['Wasmtime', 'Chrome'], vectorIds, vectorsSha256 },
  };
}
