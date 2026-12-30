import assert from 'node:assert/strict';
import { createHash, randomInt } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href : 'playwright');
const adapter = await readFile(new URL('./provider.mjs', import.meta.url), 'utf8');
const template = await readFile('examples/moonbit-check/check.mbt', 'utf8');

async function open(context, origin) {
  const page = await context.newPage();
  await page.goto(origin);
  await page.evaluate(async source => {
    if (navigator.onLine) throw Error('expected disconnected Chrome');
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    try { globalThis.adapter = await import(url); } finally { URL.revokeObjectURL(url); }
  }, adapter);
  return page;
}

export async function qualify(paths, dir, tools, runtime) {
  const browser = await chromium.launch({ channel: 'chrome', args: ['--disable-background-networking'] });
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: 'block' });
    const requests = [];
    const origin = 'https://validator.invalid/';
    await context.route('**/*', route => {
      if (route.request().url() === origin && route.request().isNavigationRequest()) {
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><link rel="icon" href="data:,">' });
      }
      requests.push(route.request().url());
      return route.abort();
    });
    const seed = await open(context, origin);
    await seed.evaluate(() => { document.body.innerHTML = '<input type=file multiple>'; });
    await seed.locator('input').setInputFiles(paths);
    await assert.rejects(seed.evaluate(() => adapter.installValidator([])), /missing moonc-web.cjs/);
    const installation = await seed.evaluate(async () => {
      const start = performance.now();
      const inputBytes = await adapter.installValidator(document.querySelector('input').files);
      return { inputBytes, installMs: performance.now() - start };
    });
    await assert.rejects(seed.evaluate(() => adapter.installValidator([
      new File(['throw Error("unverified")'], 'moonc-web.cjs'),
    ])), /stale moonc-web.cjs/);
    await seed.close();

    const page = await open(context, origin);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    const count = randomInt(100, 10000);
    const delta = randomInt(2, 100);
    let disposed = 0;
    page.on('worker', worker => worker.on('close', () => disposed++));

    const lease = await page.evaluateHandle(() => adapter.acquireValidator());
    const result = await page.evaluate(async ({ lease, count, delta, template }) => {
      if (navigator.onLine) throw Error('expected disconnected Chrome');
      const source = template.replace('count + 1U', 'adjust(count)');
      const helper = 'fn adjust(x : UInt) -> UInt {\n  x + 1U\n}';
      const run = (changes, options) => lease.build({ source, helper, count, ...changes }, options);
      try {
        const first = await run({});
        if (first.error) throw Error(first.error);
        const broken = await run({ helper: helper.replace('1U', 'missing') });
        const imported = await run({ helper: 'extern "wasm" fn adjust(x : UInt) -> UInt = "host" "adjust"' });
        const control = new AbortController();
        let edited;
        const cancelled = await run({}, { signal: control.signal, onCompiling() {
          edited = run({ source: source.replace('adjust(count)', 'adjust(count) * 2U'),
            helper: helper.replace('1U', delta + 'U') });
          control.abort();
        } }).catch(error => error.name);
        return { first, broken, imported, cancelled, edited: await edited, workerBytes: lease.workerBytes };
      } finally { lease.dispose(); }
    }, { lease, count, delta, template });
    await assert.rejects(lease.evaluate(lease => lease.build({})), /AbortError|aborted/i);
    await lease.dispose();
    const { first, broken, imported, cancelled, edited, workerBytes } = result;
    // Challenge the cache on reopen, before any executable URL can be issued.
    for (const name of ['builtin.mi', 'contract.wit', 'worker.mjs', 'wasm-tools.core.wasm', 'moonc-web.cjs']) {
      const failure = await page.evaluate(async name => {
        const cache = await caches.open('loop-moonbit-validator-v1');
        const key = '/validator-inputs';
        const inputs = await (await cache.match(key)).json();
        const replacement = name === 'contract.wit' ? btoa('package example:checks@1.0.0; world other {}') : inputs['prelude.mi'];
        await cache.put(key, Response.json({ ...inputs, [name]: replacement }));
        try { (await adapter.acquireValidator()).dispose(); }
        catch (error) { return error.message; }
        finally { await cache.put(key, Response.json(inputs)); }
      }, name);
      assert.equal(failure, 'stale ' + name);
    }
    assert(broken.diagnostics?.some(d => d.level === 'error' && d.path.endsWith('/helper.mbt') && d.loc.startsWith('2:')), JSON.stringify(broken));
    assert.equal(imported.error, 'Error: core imports', JSON.stringify(imported));
    assert.equal(cancelled, 'AbortError');
    const { metrics } = await cdp.send('Performance.getMetrics');
    if (page.workers().length) await Promise.all(page.workers().map(worker => worker.waitForEvent('close', { timeout: 5000 })));
    assert.equal(page.workers().length, 0);
    assert.equal(disposed, 5);
    assert.deepEqual(requests, []);
    assert.notEqual(first.sha256, edited.sha256);
    for (const [receipt, expected] of [[first, count + 1], [edited, (count + delta) * 2]]) {
      assert.equal(receipt.value, expected, JSON.stringify(receipt));
      assert.match(receipt.sha256, /^[a-f0-9]{64}$/);
      const path = join(dir, receipt.sha256 + '.wasm');
      await writeFile(path, Buffer.from(receipt.component, 'base64'), { flag: 'wx' });
      const bytes = await readFile(path);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), receipt.sha256);
      execFileSync(tools, ['validate', '--features=-gc', path]);
      const native = execFileSync(runtime, ['run', '--invoke', 'check(' + count + ')', path], { encoding: 'utf8' });
      assert.equal(native.trim(), String(expected));
      console.log({ count, delta, expected, sha256: receipt.sha256, bytes: bytes.length, elapsedMs: receipt.elapsedMs });
    }
    console.log({ chrome: browser.version(), ...installation, workerBytes, disposed, requests,
      pageHeapAfterBytes: metrics.find(m => m.name === 'JSHeapUsedSize')?.value });
  } finally { await browser.close(); }
}
