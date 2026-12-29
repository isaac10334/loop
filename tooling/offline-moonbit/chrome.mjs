import { acquireValidator } from './provider.mjs';
import assert from 'node:assert/strict';
import { createHash, randomInt } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { json } from 'node:stream/consumers';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href : 'playwright');
const kit = await json(process.stdin);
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
  const seed = await context.newPage();
  await seed.goto(origin);
  await seed.evaluate(async kit => {
    const cache = await caches.open('tools');
    await cache.put('/kit', Response.json(kit));
  }, kit);
  await seed.close();

  const page = await context.newPage();
  await page.goto(origin);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  const count = randomInt(100, 10000);
  const delta = randomInt(2, 100);
  let disposed = 0;
  page.on('worker', worker => worker.on('close', () => disposed++));
  await assert.rejects(page.evaluateHandle(acquireValidator, 'bad'), /stale toolchain/);
  const lease = await page.evaluateHandle(acquireValidator, kit.sha256);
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
      const cancelled = await run({}, { signal: control.signal, onCompiling: () => control.abort() })
        .catch(error => error.name);
      const edited = await run({ source: source.replace('adjust(count)', 'adjust(count) * 2U'),
        helper: helper.replace('1U', delta + 'U') });
      return { first, broken, imported, cancelled, edited, workerBytes: lease.workerBytes };
    } finally { lease.dispose(); }
  }, { lease, count, delta, template: kit.template });
  await lease.dispose();
  const { first, broken, imported, cancelled, edited, workerBytes } = result;
  // Corrupt the actual cached inputs before leasing again.
  for (const [key, value] of [['builtin', kit.assets.prelude], ['wit', btoa('package example:checks@1.0.0; world other {}')]]) {
    await page.evaluate(async ({ key, value, original }) => {
      const cache = await caches.open('tools');
      const kit = await (await cache.match('/kit')).json();
      kit.assets.builtin = original;
      kit.assets[key] = value;
      await cache.put('/kit', Response.json(kit));
    }, { key, value, original: kit.assets.builtin });
    const bad = await page.evaluateHandle(acquireValidator, kit.sha256);
    const failure = await bad.evaluate(async lease => {
      try { return await lease.build({}); } finally { lease.dispose(); }
    });
    await bad.dispose();
    assert.equal(failure.error, 'Error: stale ' + key);
  }
  assert(broken.diagnostics?.some(d => d.level === 'error' && d.path.endsWith('/helper.mbt') && d.loc.startsWith('2:')), JSON.stringify(broken));
  assert.equal(imported.error, 'Error: core imports', JSON.stringify(imported));
  assert.equal(cancelled, 'AbortError');
  const { metrics } = await cdp.send('Performance.getMetrics');
  if (page.workers().length) await Promise.all(page.workers().map(worker => worker.waitForEvent('close', { timeout: 5000 })));
  assert.equal(page.workers().length, 0);
  assert.equal(disposed, 7);
  assert.deepEqual(requests, []);
  assert.notEqual(first.sha256, edited.sha256);
  for (const [receipt, expected] of [[first, count + 1], [edited, (count + delta) * 2]]) {
    assert.equal(receipt.value, expected, JSON.stringify(receipt));
    assert.match(receipt.sha256, /^[a-f0-9]{64}$/);
    const path = join(process.argv[2], receipt.sha256 + '.wasm');
    await writeFile(path, Buffer.from(receipt.component, 'base64'), { flag: 'wx' });
    const bytes = await readFile(path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), receipt.sha256);
    execFileSync(process.argv[3], ['validate', '--features=-gc', path]);
    const native = execFileSync(process.argv[4], ['run', '--invoke', 'check(' + count + ')', path], { encoding: 'utf8' });
    assert.equal(native.trim(), String(expected));
    console.log({ count, delta, expected, sha256: receipt.sha256, bytes: bytes.length, elapsedMs: receipt.elapsedMs });
  }
  console.log({ chrome: browser.version(), workerBytes, disposed, requests,
    pageHeapAfterBytes: metrics.find(m => m.name === 'JSHeapUsedSize')?.value });
} finally { await browser.close(); }
