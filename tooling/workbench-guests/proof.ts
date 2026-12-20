/** bun tooling/workbench-guests/proof.ts <private-root> <absolute-loop-executable>
 * Requires installed Chrome, PLAYWRIGHT_MODULE, wasm-tools, Rust +stable with
 * wasm32-unknown-unknown, cached Cargo dependencies, and WORKBENCH_ASC (or
 * assemblyscript@0.28.2 installed in private-root). Never runs as a unit test. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { buildGuest, prepareTranslation, runWasmtime, type GuestArtifact, type InterpretRequest } from './build.js';

const [output, executable] = process.argv.slice(2);
if (!output || !executable || !process.env.PLAYWRIGHT_MODULE) throw Error('Expected private root, loop executable and PLAYWRIGHT_MODULE');
const root = resolve(output), cli = resolve(executable);
await mkdir(root, { recursive: true });
const evidence = await mkdtemp(join(root, 'proof-'));
const exec = promisify(execFile);
const env = { ...process.env, TMP: evidence, TEMP: evidence, TMPDIR: evidence };
const execOptions = { cwd: evidence, env, windowsHide: true, timeout: 90_000 };

// Hand-computed expected values, not derived from either guest or a second host.
const requests: InterpretRequest[] = [
  { op: 'interpret', base: 10, delta: 2.5 },
  { op: 'interpret', base: -3, delta: -4 },
  { op: 'interpret', base: 0.125, delta: 0 },
  { op: 'interpret', base: -1.25, delta: 0.75 },
];
const expected = { 1: [12.5, -7, 0.125, -0.5], 2: [15, -11, 0.125, 0.25] };
const oracle = (artifact: GuestArtifact) => expected[artifact.gain].map(value => ({ value }));
const artifacts: GuestArtifact[] = [];
const native = [];
for (const language of ['rust', 'typescript'] as const) {
  for (const gain of [1, 2] as const) {
    const start = performance.now();
    const artifact = await buildGuest({ root, language, gain });
    const buildMs = performance.now() - start;
    assert.equal(artifact.language, language);
    assert.equal(artifact.gain, gain);
    assert.deepEqual(artifact.imports, []);
    artifacts.push(artifact);
    const outputs = [];
    for (const request of requests) outputs.push(await runWasmtime({ root, cli }, artifact, request));
    assert.deepEqual(outputs, oracle(artifact));
    const { plan, adapters, bytesBase64, ...receipt } = artifact;
    native.push({ ...receipt, bytes: Buffer.byteLength(bytesBase64, 'base64'), buildMs, outputs });
  }
}
for (const field of ['sha256', 'sourceSha256', 'coreSha256'] as const) assert.equal(new Set(artifacts.map(a => a[field])).size, 4);
assert.equal(new Set(artifacts.map(a => a.worldDigest)).size, 1);
assert.equal(new Set(artifacts.map(a => a.codecSha256)).size, 1);

await exec('wasm-tools', ['parse', join(import.meta.dir, 'denied.wat'), '-o', 'denied.wasm'], execOptions);
const denied = { ...artifacts[0]!, ...await prepareTranslation(await readFile(join(evidence, 'denied.wasm'))), imports: ['clock'] };
assert.deepEqual(denied.plan.imports.map(i => i.name), ['clock']);
const refusal = async (artifact: GuestArtifact, code: string) => {
  await assert.rejects(runWasmtime({ root, cli }, artifact, requests[0]!), new RegExp(code));
  return code;
};
const digestRejection = await refusal({ ...artifacts[0]!, bytesBase64: artifacts[1]!.bytesBase64 }, 'E_PLUGIN_DIGEST');
const importRejection = await refusal(denied, 'E_PLUGIN_IMPORTS');

await writeFile(join(evidence, 'cases.json'), JSON.stringify({ artifacts, denied, requests }));
const bundle = await Bun.build({ entrypoints: ['browser.ts', 'worker.ts'].map(name => join(import.meta.dir, name)),
  target: 'browser', format: 'esm', naming: '[name].[ext]', outdir: evidence });
if (!bundle.success) throw new AggregateError(bundle.logs);
const chrome = JSON.parse((await exec('node', [join(import.meta.dir, 'chrome.mjs'), evidence], execOptions)).stdout);
assert.equal(chrome.rows.length, artifacts.length);
for (const [index, artifact] of artifacts.entries()) {
  const row = chrome.rows[index];
  assert.equal(row.sha256, artifact.sha256);
  assert.deepEqual(row.outputs, oracle(artifact));
  assert.deepEqual(row.live, { closed: false, workers: 1, pendingGuestCalls: 0 });
  assert.deepEqual(row.cleanup, { closed: true, workers: 0, pendingGuestCalls: 0 });
}
assert.deepEqual(chrome.sibling, oracle(artifacts[3]!)[0]);
assert.match(chrome.digestRejection, /PURE artifact identity mismatch/);
assert.match(chrome.translationRejection, /PURE artifact identity mismatch/);
assert.match(chrome.importRejection, /PURE Components must not import host functions/);
const version = async (tool: string) => (await exec(tool, ['--version'], execOptions)).stdout.trim();
const pin = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex');
const receipt = { cli: await version(cli), cliSha256: await pin(cli), wasmTools: await version('wasm-tools'),
  browserSha256: await pin(join(evidence, 'browser.js')), workerSha256: await pin(join(evidence, 'worker.js')),
  requests, expected, wasmtime: { rows: native, digestRejection, importRejection }, chrome };
await writeFile(join(evidence, 'receipt.json'), JSON.stringify(receipt, null, 2));
console.log(JSON.stringify({ evidence, cli: receipt.cli, chrome: chrome.version, components: artifacts.length, requests: requests.length }));
