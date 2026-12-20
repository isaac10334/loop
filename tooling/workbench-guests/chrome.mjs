// Installed Chrome + operator-selected Playwright. Intercept all requests;
// neither a listening port nor a server exposing the private builds is needed.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [root] = process.argv.slice(2);
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true,
  args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
try {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const origin = 'http://127.0.0.1';
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html',
      headers: { 'content-security-policy': "default-src 'none'; script-src 'self'; worker-src 'self'" },
      body: '<!doctype html><title>Guest probe</title>' });
    if (!['/browser.js', '/worker.js'].includes(url.pathname)) return route.abort();
    return route.fulfill({ path: join(root, url.pathname.slice(1)), contentType: 'text/javascript',
      headers: { 'content-security-policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'" } });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const workers = [];
  page.on('worker', w => workers.push(w.url()));
  await page.goto(origin);
  const inputs = JSON.parse(await readFile(join(root, 'cases.json'), 'utf8'));
  const results = await page.evaluate(async ({ artifacts, denied, requests }) => {
    const { openGuest } = await import('/browser.js');
    const url = new URL('/worker.js', location.href);
    const rejection = async artifact => {
      try { const guest = await openGuest(artifact, url); await guest.dispose(); }
      catch (error) { return String(error); }
      throw Error('Invalid candidate was accepted');
    };
    const live = [], rows = [];
    try {
      for (const artifact of artifacts) {
        const guest = await openGuest(artifact, url);
        live.push(guest);
        const outputs = [];
        for (const request of requests) outputs.push(await guest.interpret(request));
        rows.push({ sha256: artifact.sha256, outputs, live: guest.inspect() });
      }
      const first = artifacts[0];
      const digestRejection = await rejection({ ...first, bytesBase64: artifacts[1].bytesBase64 });
      const translationRejection = await rejection({ ...first, translationSha256: '0'.repeat(64) });
      const importRejection = await rejection(denied);
      await live[0].dispose();
      const sibling = await live[3].interpret(requests[0]);
      return { rows, digestRejection, translationRejection, importRejection, sibling };
    } finally {
      for (const [index, guest] of live.entries()) {
        await guest.dispose();
        if (rows[index]) rows[index].cleanup = guest.inspect();
      }
    }
  }, inputs);
  assert.deepEqual(errors, []);
  assert.equal(workers.length, inputs.artifacts.length + 3);
  console.log(JSON.stringify({ version: browser.version(), workers, ...results }));
} finally { await browser.close(); }
