import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const base = process.argv[2];
if (!base || !process.env.PLAYWRIGHT_MODULE) throw Error('Expected local URL and PLAYWRIGHT_MODULE');
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true });
try {
  const themes = new Set();
  for (const host of ['editor', 'history']) for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    page.setDefaultTimeout(5000);
    const errors = [], prompts = [];
    page.on('pageerror', error => { console.error(error); errors.push(error.message); });
    let allow = false;
    page.on('dialog', dialog => {
      prompts.push(dialog.message());
      return allow ? dialog.accept() : dialog.dismiss();
    });
    const url = new URL('/' + host, base).href;
    const item = key => page.locator(`[data-loop-key="${key}"]`);
    const expand = page.locator('#expand');
    const panel = page.locator('textarea, ol');
    const height = () => panel.evaluate(node => node.offsetHeight);
    await page.goto(url);
    await item('acquire').waitFor();
    themes.add(await item('acquire').evaluate(button => getComputedStyle(button).backgroundColor));
    assert.equal(await expand.isDisabled(), true);
    await item('acquire').press('Enter');
    const step = width === 390 ? 10 : 20;
    await item(step === 10 ? 'configureCompact' : 'configure').click();
    await item('bind').click();
    await item('authorize').evaluate(button => button.click());
    await item('authorize').click();
    assert.equal(prompts.length, 1);
    assert.equal(await item('activate').count(), 0);
    assert.equal(await expand.isDisabled(), true);
    allow = true;
    await item('authorize').click();
    await item('activate').click();
    const before = await height();
    await expand.click();
    assert.equal(await height(), before + step);
    await item('revoke').click();
    assert.equal(await expand.isDisabled(), true);
    allow = false;
    await item('restore').click();
    assert.equal(await expand.isDisabled(), true);
    allow = true;
    await item('restore').click();
    assert.equal(prompts.length, 4);
    await expand.click();
    assert.equal(await height(), before + 2 * step);
    assert.match(await item('audit').innerText(), /restore/i);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole('link', { name: 'Offline recovery' }).click();
    await page.goBack();
    await item('authorize').waitFor();
    assert.equal(await expand.isDisabled(), true, 'history navigation cannot recreate consent');
    await page.reload();
    await item('active').waitFor();
    assert.equal(await expand.isDisabled(), true, 'reload cannot recreate consent');

    // Simulate a broken snapshot and an unavailable manager bundle.
    await page.evaluate(() => sessionStorage.setItem('loop.layout.v1', '{'));
    await page.reload();
    await item('phase').filter({ hasText: 'broken' }).waitFor();
    let attempts = 0;
    await page.route('**/app.ts', route => { attempts++; return route.abort(); });
    await page.getByRole('link', { name: 'Offline recovery' }).click();
    await page.getByRole('button', { name: 'Reset provider' }).click();
    await page.locator('output').filter({ hasText: 'reset' }).waitFor();
    assert.equal(attempts, 0);
    await page.unroute('**/app.ts');
    await page.goto(url);
    await item('acquire').waitFor();
    assert.equal(await expand.isDisabled(), true);
    assert.equal(prompts.length, 4);
    assert.deepEqual(errors, []);
    await page.close();
    console.log(host, width, 'passed');
  }
  assert.equal(themes.size, 2);
} finally { await browser.close(); }
