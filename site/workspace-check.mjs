/** Run against site/serve.ts. No Registry, device or account access. */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
const base = new URL((process.env.DOCS_ORIGIN ?? 'http://127.0.0.1:3098/loop').replace(/\/+$/, '') + '/');
assert(['localhost', '127.0.0.1'].includes(base.hostname));
const evidence = process.env.PROOF ?? 'target/workspace-' + Date.now();
await mkdir(evidence, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
try {
  for (const width of [390, 1440]) {
    const viewport = { width, height: width === 390 ? 844 : 900 };
    const page = await browser.newPage({
      viewport, reducedMotion: 'reduce',
      recordVideo: process.env.VIDEO === '1' ? { dir: evidence, size: viewport } : undefined,
    });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => new URL(route.request().url()).origin === base.origin
      ? route.continue() : route.abort());
    const workspace = page.locator('#workspace');
    const action = key => workspace.locator('[data-loop-key="' + key + '"]');
    const expand = workspace.locator('[data-expand]');
    const size = () => workspace.locator('[data-shutter]').evaluate(el => el.offsetHeight);
    const fits = async () => assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const shot = name => workspace.screenshot({ path: evidence + '/' + width + '-' + name + '.png' });
    const press = async (key, approve) => {
      if (approve !== undefined) page.once('dialog', dialog => approve ? dialog.accept() : dialog.dismiss());
      await action(key).press('Enter');
    };
    await page.goto(base.href, { waitUntil: 'networkidle' });
    await page.screenshot({ path: evidence + '/' + width + '-home.png' });
    await page.locator('.first-links a[href="#workspace"]').press('Enter');
    await page.waitForURL(url => url.hash === '#workspace');
    assert.match(await workspace.locator('[data-guide]').innerText(), /Acquire/);
    assert(await action('phase').isHidden());
    assert(await workspace.locator('[data-editor]').isHidden());
    await fits();
    assert(await expand.isDisabled());
    await workspace.locator('[data-inspect]').focus();
    await page.keyboard.press('Enter');
    assert(await action('details').isVisible());
    assert(await workspace.locator('[data-editor]').isVisible());
    assert.match(await action('details').innerText(), /Source transfer · 0 bytes/);
    await page.keyboard.press('Tab');
    assert(await action('acquire').evaluate(el => el === document.activeElement));
    await page.keyboard.press('Enter');
    const step = width === 390 ? 10 : 20;
    await press(step === 10 ? 'configureCompact' : 'configure');
    await press('bind');
    await press('authorize', false);
    await workspace.getByText('Permission denied', { exact: true }).first().waitFor();
    assert(await expand.isDisabled());
    assert.equal(await size(), 100);
    await fits();
    await shot('denied');
    await press('authorize', true);
    await press('activate');
    assert(await expand.evaluate(el => el === document.activeElement));
    assert.match(await workspace.locator('[data-guide]').innerText(), new RegExp('Expand \\+' + step));
    const expected = 'nocturne:02 / layout@1 / ' + step + 'px';
    assert.equal(await workspace.locator('[data-editor]').innerText(), expected);
    assert.equal(await workspace.locator('[data-preview-pin]').innerText(), expected);
    await workspace.locator('[data-inspect]').press('Enter');
    await expand.press('Enter');
    assert.equal(await size(), 100 + step);
    await shot('active');
    await press('revoke');
    assert(await expand.isDisabled());
    await workspace.locator('[data-undo]').press('Enter');
    assert.equal(await size(), 100);
    await press('restore', false);
    assert(await expand.isDisabled());
    await press('restore', true);
    assert(await expand.isEnabled());
    await page.goto(new URL('docs/quickstart.html', base).href);
    await page.goBack({ waitUntil: 'commit' });
    await action('authorize').waitFor();
    assert(await expand.isDisabled());
    assert.equal(await size(), 100);
    await page.reload();
    await action('authorize').waitFor();
    assert(await expand.isDisabled());
    assert.equal(await workspace.locator('[data-editor]').innerText(), expected);
    await press('authorize', true);
    await press('activate');
    await page.evaluate(() => sessionStorage.removeItem('loop.site.loop.layout.v1'));
    await expand.press('Enter');
    await workspace.getByText('broken', { exact: true }).waitFor();
    assert.equal(await size(), 100);
    assert(await expand.isDisabled());
    assert.equal(await action('revoke').count(), 0);
    await workspace.locator('[data-inspect]').press('Enter');
    assert.match(await action('details').innerText(), /not granted/);
    // A damaged tab record cannot reinstate a grant. Recovery must still work.
    await page.evaluate(() => sessionStorage.setItem('loop.site.loop.layout.v1', '{'));
    await page.reload();
    await workspace.getByText('broken', { exact: true }).waitFor();
    assert(await expand.isDisabled());
    page.once('dialog', dialog => dialog.accept());
    await workspace.locator('[data-reset]').press('Enter');
    await action('acquire').waitFor();
    assert.equal(await workspace.locator('[data-editor]').innerText(), 'Unbound');
    await fits();
    assert.deepEqual(errors, []);
    const video = page.video();
    await page.close();
    if (video) {
      await video.saveAs(evidence + '/' + width + '-workspace.webm');
      await video.delete();
    }
    console.log(width, 'keyboard, pins, denial, rollback and reload passed', evidence);
  }
} finally { await browser.close(); }
