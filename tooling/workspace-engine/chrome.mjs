// Trusted preparation for the offline Chrome proof. The Component gets no host imports.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transpile } from '@bytecodealliance/jco';

const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const api = 'loopkit:workspace-engine/preview-api@0.1.0';

function checkWorld(bytes) {
  // jco can omit unused imports. Compare the actual decoded outer world and
  // all its types against the source interface before handing it to jco.
  const wit = execFileSync('wasm-tools', ['component', 'wit'], { input: bytes, encoding: 'utf8' });
  const source = readFileSync(new URL('../../contracts/workspace-engine/wit/preview.wit', import.meta.url), 'utf8');
  const contract = source.slice(source.indexOf('interface preview-api'), source.indexOf('world workspace-engine'));
  const expected = `package root:component; world root { export ${api}; }
    package loopkit:workspace-engine@0.1.0 { ${contract} }`;
  const normalize = text => text.replace(/\/\/\/[^\n]*/g, '').replace(/\s+/g, ' ').trim();
  assert.equal(normalize(wit), normalize(expected), 'Unexpected workspace preview world');
}

// This function is appended to the pinned translation and runs only in Chrome.
async function serve(instantiate, api, pin, modules) {
  const instance = await instantiate(async name => {
    if (!Object.hasOwn(modules, name)) throw Error('Unknown core module');
    return WebAssembly.compile(Uint8Array.from(atob(modules[name]), c => c.charCodeAt(0)));
  }, Object.create(null));
  self.onmessage = ({ data }) => {
    if (data.pin !== pin) throw Error('Wrong preview pin');
    self.postMessage({ started: true });
    self.postMessage({ reply: instance[api].preview(data.query) });
  };
  self.postMessage({ ready: pin });
}

export async function proveChrome({ bytes, sha256, queries, directory, denied }) {
  const component = Uint8Array.from(bytes);
  assert.equal(digest(component), sha256, 'Wrong workspace preview pin');
  assert.throws(() => checkWorld(denied), /Unexpected workspace preview world/);
  checkWorld(component);
  const { files, imports } = await transpile(component, {
    name: 'preview', instantiation: 'async', wasiShim: false, nodejsCompat: false,
    typescript: false, base64Cutoff: 0,
  });
  assert.deepEqual(imports, []);
  const modules = {};
  for (const [name, data] of Object.entries(files)) {
    if (name === 'preview.js') continue;
    assert.match(name, /^preview\.core\d*\.wasm$/);
    modules[name] = Buffer.from(data).toString('base64');
  }
  const source = new TextDecoder().decode(files['preview.js']);
  const worker = `${source}\n;await (${serve})(instantiate, "${api}", "${sha256}", ${JSON.stringify(modules)});`;
  // Keep Playwright under Node even when the proof driver runs under Bun.
  const driver = fileURLToPath(new URL('./chrome-worker.mjs', import.meta.url));
  const output = execFileSync('node', [driver], {
    input: JSON.stringify({ worker, workerHash: digest(worker), pin: sha256, queries, directory }),
    maxBuffer: 64 * 1024 * 1024, encoding: 'utf8',
  });
  return JSON.parse(output);
}
