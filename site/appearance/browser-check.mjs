/** Run against local Pages and the loopback desk fixture, in fresh browser profiles. */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
const proof = resolve(process.env.PROOF ?? 'target/appearance-proof');
await mkdir(proof, { recursive: true });
const site = new URL(process.env.DOCS_ORIGIN ?? 'http://127.0.0.1:3098/loop/');
const desk = new URL(process.env.DESK_ORIGIN ?? 'http://localhost:18555/');
for (const url of [site, desk]) assert(['127.0.0.1', 'localhost'].includes(url.hostname));
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
try {
  for (const width of [390, 1440]) for (const host of ['site', 'desk']) {
    const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 960 } });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', err => errors.push(err.stack));
    page.on('request', req => {
      if (req.method() !== 'GET' || ![site.origin, desk.origin, 'null'].includes(new URL(req.url()).origin)) errors.push(req.url());
    });
    const url = host === 'site' ? new URL('marketplace/', site) : desk;
    const key = `loop-${host}-appearance-v1`;
    const dialog = page.locator('.appearance-dialog');
    const launcher = page.locator('.appearance-launch');
    const press = name => dialog.getByRole('button', { name, exact: true }).press('Enter');
    const state = async (theme, gear) => {
      await page.waitForFunction(([t, g]) => {
        const root = document.documentElement.dataset;
        return (root.loopPalette ?? null) === t && (root.loopGear ?? null) === g;
      }, [theme, gear]);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    };
    const shot = label => page.screenshot({ path: resolve(proof, `${host}-${width}-${label}.png`) });
    const start = Date.now();
    await page.goto(url.href + '?appearance=orchid');
    await dialog.getByText('Preview · Orchid').waitFor();
    console.log(host, width, 'cold preview ms', Date.now() - start);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), key), null);
    await state(null, null);
    await shot('preview');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.matches('.appearance-launch'));
    await page.keyboard.press('Enter');
    await press('Orchid');
    await dialog.getByText('Inspect pinned recipe').press('Enter');
    assert.match(await dialog.locator('code').innerText(), /9590f0d5[a-f0-9]{56}/);
    await dialog.getByText('Fork a local copy').press('Enter');
    await dialog.getByLabel('Copy name').fill('Wild iris');
    await press('Save fork');
    await press('Install Wild iris');
    await state('orchid', null);
    await press('Solar');
    await press('Install Solar');
    await state('orchid', 'solar');
    await page.reload();
    await state('orchid', 'solar');
    await launcher.scrollIntoViewIfNeeded();
    await shot('installed');
    if (host === 'site') {
      await page.goto(site.href);
      await state('orchid', 'solar');
      await launcher.scrollIntoViewIfNeeded();
      await shot('landing');
      assert(await page.locator('#install a[href$="install.ps1"]').count());
      await page.goto(new URL('playground/?example=gears#gears', site).href);
      await state('orchid', 'solar');
      assert.equal(await page.locator('#gear-drag-surface .loop-wheel').count(), 2);
      await page.getByRole('slider', { name: 'Turn the loop gears' }).press('ArrowRight');
      await shot('gears');
    }
    await launcher.press('Enter');
    await press('Revert theme');
    await state(null, 'solar');
    await press('Revert gear');
    await state(null, null);
    await dialog.getByText('Change history (5)').press('Enter');
    assert.equal(await dialog.locator('li').count(), 5);
    await page.evaluate(key => localStorage.setItem(key, '{'), key);
    await page.reload();
    await launcher.press('Enter');
    page.once('dialog', confirm => confirm.accept());
    await press('Reset damaged history');
    await dialog.getByText('Original appearance restored.').waitFor();
    await page.evaluate(() => { Storage.prototype.setItem = () => { throw Error('Denied'); }; });
    await press('Install Lagoon');
    await dialog.getByText(/Could not save/).waitFor();
    await state(null, null);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), key), '[]');
    // Hold the real lock in a sibling tab and dispose with an install queued.
    const sibling = await page.context().newPage();
    await sibling.goto(url.href);
    await sibling.evaluate(key => new Promise(acquired => {
      void navigator.locks.request(key, () => new Promise(release => {
        window.releaseLock = release;
        acquired(true);
      }));
    }), key);
    await page.reload();
    await launcher.press('Enter');
    await press('Install Lagoon');
    await sibling.waitForFunction(async key => (await navigator.locks.query()).pending.some(lock => lock.name === key), key);
    await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide')));
    await sibling.evaluate(async key => {
      window.releaseLock();
      await navigator.locks.request(key, () => {});
    }, key);
    assert.equal(await sibling.evaluate(key => localStorage.getItem(key), key), '[]');
    await sibling.close();
    assert.deepEqual(errors, []);
    await context.close();
  }
} finally { await browser.close(); }
