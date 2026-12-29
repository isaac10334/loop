import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const bundle = process.argv[2];
if (!bundle || !process.env.PLAYWRIGHT_MODULE) throw Error('Expected bundle path and PLAYWRIGHT_MODULE');
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true });
try {
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent('<!doctype html><body></body>');
    await page.addScriptTag({ path: bundle });
    const run = page.getByRole('button', { name: 'Scoped run' });
    const semantic = page.getByRole('button', { name: 'Semantic run' });
    const poll = () => page.evaluate(() => window.trial.poll());
    const pending = () => page.evaluate(() => window.trial.pending());
    // Count actual listeners even when a stale callback would silently ignore clicks.
    const cdp = await page.context().newCDPSession(page);
    const { result: { objectId } } = await cdp.send('Runtime.evaluate', {
      expression: 'document.querySelector("button")',
    });
    async function listeners() {
      const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId });
      return listeners.filter(item => item.type === 'click').length;
    }
    assert.deepEqual(await page.evaluate(() => window.trial.refusals),
      ['denied', ...Array(5).fill('unsupported-overload'), 'denied']);
    assert.equal(await page.evaluate(() => window.trial.duplicate()), 'busy');
    assert.equal(await listeners(), 1);
    await page.keyboard.press('Tab');
    await run.and(page.locator(':focus')).waitFor();
    await page.keyboard.press('Enter');
    assert.equal(await poll(), 'click');
    assert.equal(await poll(), 'empty');
    await page.keyboard.press('Tab');
    await semantic.and(page.locator(':focus')).waitFor();
    await page.keyboard.press('Enter');
    await semantic.click();
    await page.waitForFunction(() => window.trial.events.length === 2);
    assert.deepEqual(await page.evaluate(() => window.trial.events), [1, 2].map(sequence =>
      ({ key: 'run', type: 'activate', revision: 0, sequence })));
    assert.equal(await poll(), 'empty');
    await run.click();
    await run.click();
    assert.equal(await poll(), 'click');
    assert.equal(await poll(), 'empty');

    await run.click();
    assert.equal(await pending(), true);
    await page.evaluate(() => window.trial.dispose());
    assert.equal(await listeners(), 0);
    await run.click();
    assert.equal(await poll(), 'disposed');
    await page.evaluate(() => window.trial.reopen());
    assert.equal(await poll(), 'empty');
    await run.click();
    assert.equal(await pending(), true);
    await page.evaluate(() => window.trial.moveOut());
    assert.equal(await poll(), 'revoked');
    assert.equal(await listeners(), 0);

    await page.evaluate(() => window.trial.reopen());
    await run.click();
    assert.equal(await pending(), true);
    await page.evaluate(() => window.trial.revoke());
    assert.equal(await pending(), false);
    assert.equal(await listeners(), 0);
    await run.click();
    assert.equal(await poll(), 'revoked');
    assert.equal(await page.evaluate(() => window.trial.duplicate()), 'revoked');
    await page.evaluate(() => window.trial.dispose());
    const end = await page.evaluate(() => window.trial.finish());
    assert.ok(end.closed && !end.listeners && !end.pendingFrames);
    assert.deepEqual(errors, []);
    console.log(`Chrome ${browser.version()} ${width}px: keyboard, pointer, denial, queued revoke, disposal passed`);
    await page.close();
  }
} finally {
  await browser.close();
}
