// node browser-check.mjs <local URL> [new screenshot directory]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [base, output] = process.argv.slice(2);
if (!base || !process.env.PLAYWRIGHT_MODULE) throw Error('Expected local URL and PLAYWRIGHT_MODULE');
if (output) await mkdir(output);
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true });
try {
  for (const host of ['editor', 'history']) for (const width of [390, 1440]) {
    const url = new URL('/' + host + '?trial', base).href;
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const press = key => page.keyboard.press(key);
    const button = name => page.getByRole('button', { name, exact: true });
    const focused = name => button(name).and(page.locator(':focus')).waitFor();
    const snapshot = () => page.evaluate(() => window.trial.snapshot());
    const finish = (index, outcome) => page.evaluate(([i, result]) => window.trial.finish(i, result), [index, outcome]);
    async function load() {
      await page.goto(url);
      await button('Review change').waitFor();
    }
    async function inspect(text) {
      await page.getByText(text, { exact: false }).first().waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'horizontal overflow');
      if (output) await page.screenshot({ path: join(output, `${host}-${width}-${text}.png`), fullPage: true });
    }
    async function apply() {
      await focused('Review change');
      await press('Enter');
      await focused('Apply change');
      await press('Tab');
      await focused('Cancel');
      await press('Shift+Tab');
      await focused('Apply change');
      await press('Enter');
      await focused('Cancel');
    }

    await load();
    await press('Tab');
    await apply();
    await press('Escape');
    await apply();
    await finish(0, 'ok');
    await focused('Cancel');
    const pending = await snapshot();
    assert.equal(pending.active, 'standard');
    assert.deepEqual(pending.aborted, [true, false]);
    await finish(1, 'denied');
    await focused('Retry');
    await inspect('Access denied');
    await press('Enter');
    await focused('Cancel');
    await finish(2, 'failed');
    await focused('Retry');
    await inspect('Check failed');
    assert.equal((await snapshot()).active, 'standard');
    await press('Enter');
    await focused('Cancel');
    await finish(3, 'ok');
    await focused('Review change');
    await inspect('Double step active');
    const receipt = await snapshot();
    assert.equal(receipt.active, 'double');
    assert.equal(receipt.frames.length, 11);
    const panel = page.locator(host === 'editor' ? 'textarea' : 'ol');
    const height = () => panel.evaluate(node => node.offsetHeight);
    const expand = page.getByRole('button', { name: /^Expand/ });
    const before = await height();
    await expand.click();
    assert.equal(await height(), before + 20);

    await load();
    await page.evaluate(trace => window.trial.replay(trace), receipt.trace);
    await focused('Review change');
    assert.deepEqual(await snapshot(), receipt);

    await load();
    await press('Tab');
    await apply();
    await page.evaluate(() => window.trial.dispose());
    await finish(0, 'ok');
    const stopped = await snapshot();
    assert.equal(stopped.closed, true);
    assert.equal(stopped.active, 'standard');
    assert.deepEqual(stopped.aborted, [true]);
    await load();
    await expand.click();
    assert.equal(await height(), before + 10);
    await button('Review change').click();
    await button('Apply change').click();
    await expand.focus();
    await finish(0, 'denied');
    await focused(await expand.innerText());
    await button('Cancel').click();
    await focused('Review change');
    await assert.rejects(page.evaluate(event => window.trial.replay([event]), receipt.trace[0]), /Stale UI event/);
    // Also exercise the ordinary host check, without the controlled completion port.
    await page.goto(new URL('/' + host, base).href);
    await button('Review change').click();
    await button('Apply change').click();
    await focused('Review change');
    await expand.click();
    assert.equal(await height(), before + 20);
    assert.deepEqual(errors, []);
    await page.close();
    console.log(host, width, 'keyboard, stale reply, denial, retry, replay and disposal passed');
  }
} finally {
  await browser.close();
}
