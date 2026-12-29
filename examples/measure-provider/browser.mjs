import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const api = 'sample:measure/scale@1.0.0';
export const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

export function inspectComponent(bytes, sha256) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > 32 * 1024 * 1024)
    throw Error('Invalid component bytes or size');
  const component = Buffer.from(bytes);
  if (digest(component) !== sha256) throw Error('artifact pin mismatch');
  function inspect(args) {
    const result = spawnSync('wasm-tools', args, {
      input: component, encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 262144,
    });
    if (result.status !== 0) throw Error('wasm-tools ' + args.join(' ') + ' failed');
    return result.stdout;
  }
  inspect(['validate']);
  return {component, wit: normalize(inspect(['component', 'wit']))};
}

export const normalize = s => s.replace(/\/\/\/[^\n]*/g, '').replace(/\s+/g, ' ').trim();

export function admit(bytes, sha256) {
  const {component, wit: actual} = inspectComponent(bytes, sha256);
  const expected = `package root:component; world root { export ${api}; }
    package sample:measure@1.0.0 {
      interface scale { double: func(value: u32) -> result<u32, u32>; }
    }`;
  if (/\bimport /.test(actual)) throw Error('imports denied');
  const exported = actual.match(/\bexport ([^; ]+);/)?.[1];
  if (exported !== api) throw Error(`unexpected export ${exported}`);
  if (actual !== normalize(expected)) throw Error('Unexpected component world');
  return component;
}

// This code runs inside the dedicated worker. No host functions are linked.
function serve(instantiate, api, pin, isComponentError) {
  self.onmessage = async ({data}) => {
    try {
      if (self.navigator.onLine || data.pin !== pin) throw Error();
      const start = performance.now();
      const modules = Object.create(null);
      await Promise.all(Object.entries(data.modules).map(async ([name, bytes]) => {
        modules[name] = await WebAssembly.compile(bytes);
      }));
      const compiled = performance.now();
      const instance = await instantiate(name => {
        if (!Object.hasOwn(modules, name)) throw Error();
        return Promise.resolve(modules[name]);
      }, Object.create(null));
      const double = instance[api].double;
      if (typeof double !== 'function') throw Error();
      self.onmessage = ({data}) => {
        if (data.pin !== pin) throw Error('Pin mismatch');
        let result;
        try { result = {ok: double(data.input)}; }
        catch (error) {
          if (!isComponentError(error)) {
            self.postMessage({failure: 'Component trapped'});
            return;
          }
          result = {err: error.payload};
        }
        const value = result.ok ?? result.err;
        if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw Error('Invalid result');
        self.postMessage({result});
      };
      self.postMessage({ready: pin, compileMs: compiled - start, instantiateMs: performance.now() - compiled});
    } catch { self.postMessage({failure: 'Worker instantiation failed'}); }
  };
}

async function exercise({pin, inputs, hashes, oneShot}) {
  if (navigator.onLine || await fetch('/blocked').then(() => true, () => false))
    throw Error('Offline check failed');
  const modules = globalThis.staged;
  delete globalThis.staged;
  for (const [name, hash] of Object.entries(hashes)) {
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', modules[name]));
    if ('sha256:' + Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('') !== hash)
      throw Error('Translated bytes changed');
  }
  const url = URL.createObjectURL(new Blob([modules['scale.js']], {type: 'text/javascript'}));
  delete modules['scale.js'];
  let worker, pending, closed = false;
  function dispose(error) {
    if (closed) return;
    closed = true;
    worker?.terminate();
    pending?.reject(error);
  }
  const disposedError = Error('Worker disposed');
  async function request(message, transfers = []) {
    if (closed) throw disposedError;
    return new Promise((resolve, reject) => {
      pending = {resolve, reject};
      worker.postMessage(message, transfers);
    }).finally(() => { pending = undefined; });
  }
  const call = async input => (await request({pin, input})).result;
  const start = performance.now();
  const timer = setTimeout(() => dispose(Error('Worker deadline exceeded')), 30000);
  try {
    worker = new Worker(url, {type: 'module'});
    worker.onerror = worker.onmessageerror = () => dispose(Error('Worker execution failed'));
    worker.onmessage = ({data}) => data.failure ? dispose(Error(data.failure)) : pending?.resolve(data);
    const ready = await request({pin, modules, inputs}, Object.values(modules).map(m => m.buffer));
    if (ready.ready !== pin) throw Error('Worker pin mismatch');
    if (oneShot) return ready.receipt;
    const beforeCall = performance.now();
    const initial = await call(inputs[0]);
    const first = performance.now();
    const results = [];
    for (const input of inputs) results.push(await call(input));
    const end = performance.now();
    if (end - start > 30000) throw Error('Worker deadline exceeded');
    dispose();
    const refusedAfterDispose = await call(inputs[0]).then(() => false, e => e === disposedError);
    if (!refusedAfterDispose) throw Error('Disposed worker reused');
    const firstCallMs = first - beforeCall;
    return {initial, results, compileMs: ready.compileMs, instantiateMs: ready.instantiateMs,
      firstCallMs, coldMs: ready.instantiateMs + firstCallMs, warmMs: end - first,
      warmCalls: inputs.length, refusedAfterDispose};
  } finally {
    clearTimeout(timer);
    dispose();
    URL.revokeObjectURL(url);
  }
}

export async function browser({bytes, sha256, cases, chromium, executablePath, transpile}) {
  const component = admit(bytes, sha256);
  if (!Array.isArray(cases) || cases.length < 2 || cases.length > 256 ||
      cases.some(({input}) => !Number.isInteger(input) || input < 0 || input > 0xffffffff))
    throw Error('Expected cold and warm u32 cases');
  const start = performance.now();
  const {files, imports} = await transpile(component, {
    name: 'scale', instantiation: 'async', wasiShim: false, nodejsCompat: false,
    typescript: false, base64Cutoff: 0,
  }).catch(() => { throw Error('Component translation failed'); });
  const translateMs = performance.now() - start;
  if (imports.length || Object.keys(files).some(name => !/^scale\.(js|core\d*\.wasm)$/.test(name)))
    throw Error('Unexpected translation dependencies');
  // jco may scope its error class inside instantiate. Capture the actual constructor
  // to separate WIT result errors from traps, even when both carry numeric data.
  const source = new TextDecoder().decode(files['scale.js']);
  const marker = 'class ComponentError extends Error {';
  if (source.split(marker).length !== 2) throw Error('Unexpected jco error binding');
  files['scale.js'] = Buffer.from(`let proofErrorType;
${source.replace(marker, marker + ' static { proofErrorType = this; }')}
;(${serve})(instantiate, "${api}", "${sha256}", e => e instanceof proofErrorType);`);
  const {proof, ...runtime} = await offlineWorker({
    chromium, executablePath, files, pin: sha256, inputs: cases.map(c => c.input),
  });
  if (!isDeepStrictEqual(proof.initial, cases[0].expected) ||
      !isDeepStrictEqual(proof.results, cases.map(c => c.expected))) throw Error('WIT results differ');
  return {...proof, sha256, interface: api, translateMs, ...runtime};
}

export async function offlineWorker({chromium, executablePath, files, pin, inputs, oneShot = false}) {
  const chrome = await chromium.launch({
    ...(executablePath ? {executablePath} : {channel: 'chrome'}),
    headless: true, args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'],
  });
  try {
    const context = await chrome.newContext({offline: true, serviceWorkers: 'block'});
    const origin = 'https://scale.invalid/';
    await context.route('**/*', route => route.request().url() === origin
      ? route.fulfill({contentType: 'text/html', body: '<!doctype html><title>Scale</title>',
        headers: {'Content-Security-Policy': "default-src 'none'; worker-src blob:; script-src 'wasm-unsafe-eval'"}})
      : route.abort());
    const page = await context.newPage();
    await page.goto(origin);
    let opened = 0, stopped = 0;
    page.on('worker', worker => {
      opened++;
      worker.once('close', () => stopped++);
    });
    const hashes = {};
    // Keep large core modules out of JS source and bound each Playwright message.
    for (const [name, file] of Object.entries(files)) {
      hashes[name] = digest(file);
      const data = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
      const chunk = 1536 * 1024;
      for (let offset = 0; offset < data.length; offset += chunk) {
        await page.evaluate(({name, size, offset, base64}) => {
          const staged = globalThis.staged ??= Object.create(null);
          const target = staged[name] ??= new Uint8Array(size);
          if (target.setFromBase64) target.subarray(offset).setFromBase64(base64);
          else {
            const raw = atob(base64);
            for (let i = 0; i < raw.length; i++) target[offset + i] = raw.charCodeAt(i);
          }
        }, {name, size: data.length, offset, base64: data.subarray(offset, offset + chunk).toString('base64')});
      }
    }
    const proof = await page.evaluate(exercise, {pin, inputs, hashes, oneShot});
    await Promise.all(page.workers().map(worker => worker.waitForEvent('close', {timeout: 10000})));
    if (opened !== 1 || stopped !== 1 || page.workers().length) throw Error('Worker disposal unconfirmed');
    return {proof, hashes, opened, stopped, disposed: true, offline: true, version: chrome.version()};
  } finally { await chrome.close(); }
}
