/** Run with Bun for Workbench bundling and Node for Playwright's Chrome transport. */
import assert from 'node:assert/strict';
import { createHash, randomInt } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inputPaths } from './inputs.mjs';
import { pins } from './provider.mjs';

const [compiler, bundle, validator, runtime, url] = process.argv.slice(2);
if (!runtime) throw Error('Expected moonc-web.cjs, library bundle directory, wasm-tools and wasmtime');
if (process.versions.bun) {
  assert.equal(process.argv.length, 6);
  const { moonbitRoutes } = await import('../workbench/moonbit.ts');
  const route = await moonbitRoutes();
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0,
    fetch: request => route(new URL(request.url)) ?? new Response(null, { status: 404 }) });
  try {
    const child = spawn('node', [...process.argv.slice(1), new URL('moonbit/', server.url).href],
      { stdio: ['pipe', 'pipe', 'inherit'] });
    // The first output byte requests shutdown. EOF acknowledges before offline navigation.
    child.stdout.once('data', async () => {
      await server.stop(true);
      child.stdin.end();
    });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
  } finally { await server.stop(true); }
} else {
  assert.equal(process.argv.length, 7);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/moonbit\/$/);
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href : 'playwright');
  const browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true, args: ['--disable-background-networking'] });
  try {
    const dir = await mkdtemp(join(tmpdir(), 'workbench-validator-'));
    try { await qualify(browser, dir); }
    finally { await rm(dir, { recursive: true, force: true }); }
  } finally { await browser.close(); }
}

async function qualify(browser, dir) {
  const paths = inputPaths(compiler, bundle);
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  assert.equal(sha(await readFile(validator)), '3be416990124225fb4b683c8add1d910ea5bccb67de0963dab13a5599b685829');
  assert.equal(sha(await readFile(runtime)), 'f0c4bc5dacd3b94e792ac2aaaa5d57720ec493dfbaef2d0bf57b37e1c029e832');
  let inputBytes = 0;
  for (const [i, name] of Object.keys(pins).entries()) {
    const bytes = await readFile(paths[i]);
    assert.equal(sha(bytes), pins[name], name);
    inputBytes += bytes.length;
  }

  // A failed first install must not leave the user waiting for ready forever.
  const incomplete = await browser.newContext();
  await incomplete.route(url + 'app.css', route => route.request().serviceWorker()
    ? route.abort() : route.continue());
  const failed = await incomplete.newPage();
  await failed.goto(url);
  await failed.locator('#offline').filter({ hasText: 'Offline setup failed' }).waitFor({ timeout: 10000 });
  await incomplete.close();

  const context = await browser.newContext();
  await context.route('**/*', route => [url, url + 'app.css', url + 'app.js', url + 'sw.js'].includes(route.request().url())
    ? route.continue() : route.abort());
  const seed = await context.newPage();
  await seed.goto(url);
  assert.equal(seed.url(), url);
  await seed.locator('#offline').filter({ hasText: 'Ready' }).waitFor();
  await context.setOffline(true);
  process.stdout.write('stop');
  process.stdin.resume();
  await once(process.stdin, 'end');
  await seed.close();

  let disposed = 0;
  const requests = [], errors = [];
  context.on('request', request => {
    if (/^https?:/.test(request.url()) && ![url, url + 'app.css', url + 'app.js'].includes(request.url())) {
      requests.push(request.url());
    }
  });
  async function reopen() {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    page.on('worker', worker => worker.on('close', () => disposed++));
    const response = await page.goto(url);
    assert.equal(page.url(), url);
    assert(response.fromServiceWorker());
    assert.equal(await page.evaluate(() => navigator.onLine), false);
    await page.locator('#editor').waitFor();
    return page;
  }

  let page = await reopen();
  async function select(file) {
    await page.locator('#file').selectOption(file);
    return page.locator('#editor');
  }
  const count = randomInt(100, 10000), delta = randomInt(2, 100);
  const source = 'pub fn check(count : UInt) -> UInt { adjust(count) }';
  const helper = 'fn adjust(x : UInt) -> UInt {\n  x + 1U\n}';
  const install = performance.now();
  assert.equal(page.url(), url);
  await page.locator('#inputs').setInputFiles(paths);
  await page.locator('#installation').filter({ hasText: 'Installed' }).waitFor();
  const installMs = performance.now() - install;
  for (const file of ['check.mbt', 'helper.mbt']) assert.equal(await (await select(file)).inputValue(), '');
  await (await select('helper.mbt')).fill(helper.replace('1U', 'missing'));
  await (await select('check.mbt')).fill(source);
  await page.locator('#count').fill(String(count));

  async function build(expected) {
    const start = performance.now();
    await page.locator('#build').click();
    const notice = page.locator('#notice');
    await notice.filter({ hasText: /Failed|Cancelled|Ran/ }).waitFor({ timeout: 45000 });
    assert.match(await notice.innerText(), expected, await page.locator('#diagnostic').innerText());
    return performance.now() - start;
  }
  await build(/Failed/);
  const diagnostic = page.locator('#diagnostic');
  assert.match(await diagnostic.innerText(), /helper\.mbt:2:/);
  await diagnostic.locator('button').first().click();
  assert.equal(await page.locator('#file').inputValue(), 'helper.mbt');
  assert.equal(await page.locator('#editor').evaluate(editor =>
    editor.value.slice(editor.selectionStart, editor.selectionEnd).trim()), 'x + missing');
  await page.locator('#editor').fill(helper);
  await page.evaluate(() => {
    const notice = document.querySelector('#notice');
    const observer = new MutationObserver(() => {
      if (notice.textContent.includes('Compiling')) {
        observer.disconnect();
        document.querySelector('#cancel').click();
      }
    });
    observer.observe(notice, { childList: true, subtree: true, characterData: true });
  });
  await build(/Cancelled/);
  assert(await page.locator('#export').isDisabled());

  async function replay(name, check, adjust, expected) {
    const elapsedMs = await build(/Ran/);
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#export').click()]);
    const file = join(dir, name + '.json'), out = join(dir, name);
    await download.saveAs(file);
    const receipt = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(receipt.count, count);
    assert.equal(receipt.value, expected);
    assert.deepEqual(receipt.pins, pins);
    execFileSync(process.execPath, [join(import.meta.dirname, 'unpack.mjs'), file, out]);
    assert.deepEqual(JSON.parse(await readFile(join(out, 'pins.json'), 'utf8')), pins);
    assert.equal(await readFile(join(out, 'check.mbt'), 'utf8'), check);
    assert.equal(await readFile(join(out, 'helper.mbt'), 'utf8'), adjust);
    for (const binding of ['ffi.mbt', 'contract.wit']) assert.equal(sha(await readFile(join(out, binding))), pins[binding]);
    const wasm = join(out, 'validator.wasm');
    const bytes = await readFile(wasm);
    assert.equal(sha(bytes), receipt.sha256);
    execFileSync(resolve(validator), ['validate', '--features=-gc', wasm]);
    const native = execFileSync(resolve(runtime), ['run', '--invoke', 'check(' + count + ')', wasm], { encoding: 'utf8' });
    assert.equal(native.trim(), String(expected));
    console.error({ name, count, expected, elapsedMs, sha256: receipt.sha256, bytes: bytes.length });
    return receipt.sha256;
  }
  const first = await replay('first', source, helper, count + 1);
  await page.close();
  page = await reopen();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  assert.equal(await (await select('check.mbt')).inputValue(), source);
  assert.equal(await (await select('helper.mbt')).inputValue(), helper);
  assert.equal(await page.locator('#count').inputValue(), String(count));
  assert(await page.locator('#export').isDisabled());
  const edited = source.replace('adjust(count)', 'adjust(count) * 2U');
  const changed = helper.replace('1U', delta + 'U');
  await (await select('check.mbt')).fill(edited);
  await (await select('helper.mbt')).fill(changed);
  await page.locator('#count').fill(String(count));
  assert.notEqual(first, await replay('changed', edited, changed, (count + delta) * 2));
  const { metrics } = await cdp.send('Performance.getMetrics');
  assert.equal(page.workers().length, 0);
  assert.equal(disposed, 4);
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, []);
  console.error({ chrome: browser.version(), inputBytes, installMs, disposed, requests,
    pageHeapAfterBytes: metrics.find(m => m.name === 'JSHeapUsedSize')?.value });
}
