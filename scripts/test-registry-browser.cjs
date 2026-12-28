// Opt-in only. With Bun, Chrome and playwright-core available (e.g. NODE_PATH):
// node scripts/test-registry-browser.cjs SITE_ORIGIN READER_ORIGIN MENU.json REVIEWED_MENU_SHA256
// Use a separately reviewed public menu, as for deploy/probe-registry.py. No
// site assets, private source, registry credentials or existing profiles needed.
const { chromium } = require('playwright-core');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');

const hash = data => createHash('sha256').update(data).digest('hex');
async function main([site, origin, menu, digest, ...extra]) {
  assert(!extra.length && /^[a-f0-9]{64}$/.test(digest), 'Expected site, reader, menu and reviewed SHA-256');
  for (const url of [site, origin]) {
    assert(new URL(url).origin === url && /^(https:\/\/|http:\/\/127\.0\.0\.1(:|$))/.test(url), 'Expected HTTPS or HTTP loopback origin');
  }
  assert(site !== origin, 'Expected cross-origin read');
  const bytes = readFileSync(menu);
  assert(hash(bytes) === digest, 'Menu hash mismatch');
  const { schema, kits = [], entries } = JSON.parse(bytes);
  assert(schema === 1 && Array.isArray(kits) && Array.isArray(entries) && kits.length + entries.length > 0);
  const pins = entries.map(({ release_id, source, source_sha256, digest, target, license, revision }) => {
    assert(typeof source === 'string' && hash(source) === source_sha256, 'Source pin mismatch');
    return { release_id, source_sha256, digest, target, license, revision };
  });
  const client = execFileSync('bun', ['build', join(__dirname, 'test-registry-browser-client.js'), '--target=browser', '--format=iife'], { encoding: 'utf8' });
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    // Chrome prompts for public-to-loopback fetches. Grant only this blank
    // page's origin in the disposable context when testing a local reader.
    if (new URL(origin).hostname === '127.0.0.1') {
      await page.context().grantPermissions(['local-network-access'], { origin: site });
    }
    // Only synthesize the empty document. Remove routing before any API read
    // (Playwright routing disables HTTP caching). Never forge Origin or CORS.
    const document = `${site}/`;
    await page.route(document, route => route.fulfill({ contentType: 'text/html', body: '<link rel="icon" href="data:,">' }));
    await page.goto(document);
    await page.unroute(document);
    await page.addScriptTag({ content: client });
    const replies = [];
    page.on('response', response => replies.push(response));
    for (let i = 0; i < 2; i++) {
      await page.evaluate(input => globalThis.review(input), { origin, kits, entries: pins });
    }
    await page.context().setOffline(true);
    await page.evaluate(() => globalThis.checkOffline());
    assert(replies.length === 2 * (2 + kits.length + pins.length), 'Unexpected request count');
    for (const reply of replies) {
      const request = await reply.request().allHeaders();
      assert(request.origin === site && !request.cookie && !request.authorization && !request.referer, 'Unexpected request identity');
      const headers = await reply.allHeaders();
      assert(headers['access-control-allow-origin'] === site && !headers['access-control-allow-credentials'], 'Expected exact anonymous CORS');
    }
    console.log(`Chrome ${browser.version()}: ${replies.length} cross-origin no-store reads; ${kits.length} kits, ${pins.length} Components verified twice`);
  } finally { await browser.close(); }
}
main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
