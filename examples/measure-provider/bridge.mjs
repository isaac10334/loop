import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { api, digest } from './browser.mjs';
import { browserBridge } from './bridge-browser.mjs';
import { admitConsumer } from './consumer.mjs';

const [executable, directory] = process.argv.slice(2);
if (process.argv.length !== 4 || !isAbsolute(executable) || !isAbsolute(directory))
  throw Error('Pass absolute paths to bridge and the compiled provider directory');

function read(name, limit = 32 << 20) {
  const path = join(directory, name);
  const stat = statSync(path);
  assert(stat.isFile() && stat.size <= limit, name);
  return readFileSync(path);
}

function compile(source) {
  return execFileSync('wasm-tools', ['parse'], {input: source, windowsHide: true, timeout: 30000});
}

const receipt = JSON.parse(read('artifacts.json', 256 << 10));
assert.equal(receipt.format, 'loop-guest-pair-v1');
assert.deepEqual(receipt.pin, {
  world: 'sample:measure/provider@1.0.0', profile: 'sync-data@1',
  release: 'sha256:36bd4c9f042b756a5e5a11c74f6ad72d7a6e06ea39a14ae12bb2ff33dd0ed23f',
});
// Read expectations from the contract checkout, never from either implementation.
const vectors = readFileSync(new URL('../../contracts/measure/vectors.json', import.meta.url));
assert.equal(digest(vectors), receipt.vectors);
const {cases} = JSON.parse(vectors);
const inputs = cases.map(c => c.input);
const expected = ['rust', 'typescript', 'trusted'].map(name => ({
  name, results: cases.map(c => c.expected),
}));

const source = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const trap = source('trap.wat');
const consumer = source('consumer.wat');
const bytes = {
  consumer: compile(consumer), rust: read('rust.wasm'), typescript: read('typescript.wasm'),
  wrong: read('wrong.wasm'), clock: read('clock.wasm'), trap: compile(trap),
  shape: compile(trap.replace('"value" u32', '"value" s32')),
};
const pins = Object.fromEntries(Object.entries(bytes).map(([name, data]) => [name, digest(data)]));
for (const name of ['rust', 'typescript']) assert.equal(pins[name], receipt[name].sha256);
assert.notEqual(pins.rust, pins.typescript);
assert.equal(pins.consumer, 'sha256:403dba1b95786e4067c6cf50fb1fd57ca088154b925ac59fc594d2e57a1196c5');

const jco = '@bytecodealliance/jco';
assert.equal(JSON.parse(readFileSync(new URL('../package.json', import.meta.resolve(jco)))).version, '1.15.2');
const {transpile} = await import(jco);
const {PLAYWRIGHT_MODULE, CHROME_EXECUTABLE: executablePath} = process.env;
const {chromium} = await import(PLAYWRIGHT_MODULE ? pathToFileURL(resolve(PLAYWRIGHT_MODULE)).href : 'playwright');

// Freeze one input set. Wasmtime checks the hashes again after opening each file.
const stage = mkdtempSync(join(tmpdir(), 'measure-bridge-'));
try {
  // Use matching byte pins for malformed worlds to exercise structural checks.
  for (const [altered, denial] of [
    [consumer.replace(api, 'sample:measure/scale@1.0.1'), 'wrong service'],
    [consumer.replace('"value" u32', '"value" s32'), 'unexpected signature'],
    [consumer.replace('(component', '(component (import "clock" (func))'), 'expected one import'],
  ]) {
    const candidate = compile(altered);
    const pin = digest(candidate);
    assert.throws(() => admitConsumer(candidate, pin), /Unexpected consumer world/);
    writeFileSync(join(stage, 'consumer.wasm'), candidate);
    const rejected = spawnSync(executable, [stage], {
      input: JSON.stringify({pins: {...pins, consumer: pin}, inputs}),
      windowsHide: true, timeout: 30000, encoding: 'utf8',
    });
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stderr.trim(), 'Error: ' + denial);
  }
  for (const [name, data] of Object.entries(bytes))
    writeFileSync(join(stage, name + '.wasm'), data);
  const native = JSON.parse(execFileSync(executable, [stage], {
    input: JSON.stringify({pins, inputs}), windowsHide: true, timeout: 120000, maxBuffer: 256 << 10,
  }));
  assert.deepEqual(native, expected);
  const chrome = await browserBridge({bytes, pins, inputs, chromium, executablePath, transpile});
  assert.deepEqual(chrome, expected);
  console.log(JSON.stringify({interface: api, pins, vectors: receipt.vectors, native, chrome}));
} finally {
  rmSync(stage, {recursive: true});
}
