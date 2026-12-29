import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { admit, api, browser, digest } from './browser.mjs';

const [executable, directory] = process.argv.slice(2);
if (process.argv.length !== 4 || !isAbsolute(executable) || !isAbsolute(directory))
  throw Error('Pass absolute paths to measure_provider and the compiled directory');

function read(name, limit) {
  const path = join(directory, name);
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > limit) throw Error(`Invalid file or size: ${name}`);
  return readFileSync(path);
}

const artifacts = JSON.parse(read('artifacts.json', 256 << 10));
const vectors = read('vectors.json', 64 << 10);
assert.equal(digest(vectors), artifacts.vectors, 'vectors.json pin mismatch');
const {version, cases} = JSON.parse(vectors);
const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
assert(version === 1 && Array.isArray(cases) && cases.length >= 2 && cases.length <= 256);
for (const {input, expected} of cases) {
  assert(u32(input) && expected && Object.keys(expected).length === 1 &&
    (u32(expected.ok) || u32(expected.err)), 'Expected u32 input and tagged u32 outcome');
}
assert(cases.some(c => 'ok' in c.expected) && cases.some(c => 'err' in c.expected));

const jco = '@bytecodealliance/jco';
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.resolve(jco))));
assert.equal(manifest.version, '1.15.2');
const {transpile} = await import(jco);
const {PLAYWRIGHT_MODULE, CHROME_EXECUTABLE: executablePath} = process.env;
const {chromium} = await import(PLAYWRIGHT_MODULE ? pathToFileURL(resolve(PLAYWRIGHT_MODULE)).href : 'playwright');

// A fresh process per artifact keeps the Wasmtime engine cold. A compiler
// failure, trap, timeout or unexpected denial cannot satisfy a control.
function native(name, pin, denial) {
  // Send the checked bytes. Never reopen the file between the two hosts.
  const result = spawnSync(executable, [join(directory, name), pin], {
    input: vectors, windowsHide: true, encoding: 'utf8', timeout: 12 * 60_000, maxBuffer: 256 << 10,
  });
  if (result.error) throw result.error;
  if (denial) {
    assert.equal(result.status, 1, `${name} was not refused normally`);
    assert.equal(result.stderr.trim(), `Error: ${denial}`);
    assert.equal(result.stdout, '');
    return;
  }
  assert.equal(result.status, 0, `${name}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

const limit = 32 << 20;
const controls = {};
for (const [name, denial] of [
  ['wrong.wasm', 'unexpected export sample:measure/scale@2.0.0'],
  ['clock.wasm', 'imports denied'],
  ['rust.wasm', 'artifact pin mismatch'],
]) {
  const bytes = read(name, limit);
  const sha256 = digest(bytes);
  const pin = name === 'rust.wasm' ? 'sha256:' + '0'.repeat(64) : sha256;
  assert.throws(() => admit(bytes, pin), {message: denial});
  native(name, pin, denial);
  controls[name] = {sha256, pin, wasmtime: denial, chromeAdapter: denial};
}

const guests = {};
for (const language of ['rust', 'typescript']) {
  const name = language + '.wasm';
  const bytes = read(name, limit);
  const {sha256} = artifacts[language];
  assert.equal(digest(bytes), sha256, `${name} pin mismatch`);
  const wasmtime = native(name, sha256);
  const chrome = await browser({bytes, sha256, cases, chromium, executablePath, transpile});
  for (const proof of [wasmtime, chrome]) {
    assert.equal(proof.interface, api);
    assert.equal(proof.sha256, sha256);
    assert.deepEqual(proof.initial, cases[0].expected);
    assert.deepEqual(proof.results, cases.map(c => c.expected));
    assert.equal(proof.warmCalls, cases.length);
    assert(proof.disposed && proof.refusedAfterDispose);
  }
  guests[language] = {bytes: bytes.length, wasmtime, chrome};
}
assert.notEqual(artifacts.rust.sha256, artifacts.typescript.sha256);
console.log(JSON.stringify({interface: api, jco: manifest.version, vectorsSha256: digest(vectors),
  cases, controls, guests}));
