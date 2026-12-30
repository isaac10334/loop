import { inputPaths } from './inputs.mjs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { qualify } from './chrome.mjs';

const [compiler, bundle, validator, wasmtime] = process.argv.slice(2);
if (!wasmtime) throw Error('Expected moonc-web.cjs, library bundle directory, wasm-tools and wasmtime');
async function pinned(path, pin) {
  assert.equal(createHash('sha256').update(await readFile(path)).digest('hex'), pin, path);
  return resolve(path);
}

// These two native executables are used exclusively for independent replay.
const tools = await pinned(validator, '3be416990124225fb4b683c8add1d910ea5bccb67de0963dab13a5599b685829');
const runtime = await pinned(wasmtime, 'f0c4bc5dacd3b94e792ac2aaaa5d57720ec493dfbaef2d0bf57b37e1c029e832');
const dir = await mkdtemp(join(tmpdir(), 'validator-'));
try {
  await qualify(inputPaths(compiler, bundle), dir, tools, runtime);
} finally { await rm(dir, { recursive: true, force: true }); }
