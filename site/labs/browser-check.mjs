/** Run against a local docs build with LABS_SITE (including the Pages prefix) and PLAYWRIGHT_MODULE. */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';

const { LABS_SITE, PLAYWRIGHT_MODULE, CHROME_PATH, LABS_EVIDENCE } = process.env;
assert(LABS_SITE && PLAYWRIGHT_MODULE, 'Set LABS_SITE and PLAYWRIGHT_MODULE');
const site = new URL(LABS_SITE.replace(/\/?$/, '/'));
assert.equal(site.hostname, '127.0.0.1', 'Only test loopback builds');
if (LABS_EVIDENCE) await mkdir(LABS_EVIDENCE, { recursive: true });
const { chromium } = await import(PLAYWRIGHT_MODULE);
const browser = await chromium.launch({ executablePath: CHROME_PATH,
  args: ['--disable-background-networking'], ignoreDefaultArgs: ['--disable-back-forward-cache'] });
const errors = [];
const key = `loop:rosette:v1:${site.pathname}`;
const active = { lobes: 11, twist: -3 }, previous = { lobes: 5, twist: -4 };
try {
  for (const width of [1440, 768, 360]) {
    const page = await browser.newPage({ viewport: { width, height: 960 }, hasTouch: width === 360, reducedMotion: 'reduce' });
    page.setDefaultTimeout(6000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    const lab = page.locator('.loop-lab:visible');
    const control = name => lab.locator(`[data-loop-key="${name}"]`);
    const act = name => width === 360 ? control(name).tap() : control(name).press('Enter');
    const focused = name => control(name).evaluate(button => button === document.activeElement);
    const stored = () => page.evaluate(key => sessionStorage.getItem(key), key);
    const load = example => page.goto(new URL(`playground/?example=${example}&search=private-query`, site).href);
    const shot = async name => {
      await page.evaluate(() => document.fonts.ready);
      assert.equal(await page.evaluate(() => document.body.scrollWidth), width);
      assert.equal(await lab.evaluate(el => el.getAnimations({ subtree: true }).length), 0);
      if (LABS_EVIDENCE) await lab.screenshot({ path: join(LABS_EVIDENCE, `${name}-${width}.png`) });
    };
    async function roundTrip() {
      await lab.getByRole('link', { name: 'View in Marketplace' }).click();
      await page.getByRole('link', { name: 'Open in Playground' }).click();
      await control('inspect').waitFor();
    }
    async function rebind() {
      // Exercise disposal even on browsers that decline to cache this particular page.
      await lab.evaluate(el => {
        const stale = el.querySelector('[data-loop-key="inspect"]');
        stale.click();
        for (let i = 0; i < 3; ++i) {
          window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
          if (el.isConnected) throw Error('Lab survived pagehide');
          window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        }
        stale.click();
      });
      await control('inspect').waitFor();
      assert.equal(await control('details').count(), 0);
    }

    await load('transform');
    await control('dial').waitFor();
    await page.context().setOffline(true);
    await act('validate');
    assert.equal(await stored(), null);
    await act('activate');
    if (width !== 360) assert(await focused('rollback'));
    await control('dial').fill(' { "twist": -3, "lobes": 11 } ');
    await act('validate'); await act('activate');
    const proof = await lab.locator('svg').innerHTML();
    await control('dial').fill('private-draft'); await act('validate');
    assert(await control('activate').isDisabled());
    assert.equal(await stored(), JSON.stringify([active, previous]));
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify(sessionStorage)), /private-query|private-draft/);
    await page.context().setOffline(false);
    await roundTrip();
    assert.equal(await control('dial').inputValue(), JSON.stringify(active));
    assert.match(await control('status').innerText(), /Roll back for 5 lobes, twist -4/);
    assert.equal(await lab.locator('svg').innerHTML(), proof);
    await shot('restored');
    await page.reload(); await rebind();
    assert.equal(await lab.locator('svg').innerHTML(), proof);
    await act('rollback');
    assert.equal(await stored(), JSON.stringify([previous]));
    await page.reload();
    assert.equal(await control('dial').inputValue(), JSON.stringify(previous));
    assert(await control('rollback').isDisabled());
    await act('reset'); assert.equal(await stored(), null);
    // A back/forward-cache hit fires pageshow rather than another load event.
    await page.goBack({ waitUntil: 'commit' });
    await page.getByRole('link', { name: 'Open in Playground' }).waitFor();
    await page.goBack({ waitUntil: 'commit' });
    assert.match(await lab.locator('.lab-art p').innerText(), /9 lobes/);
    await page.evaluate(key => sessionStorage.setItem(key, '[{"lobes":4,"twist":3},{"grant":true}]'), key);
    await page.reload();
    assert.match(await lab.locator('.lab-art p').innerText(), /9 lobes/);
    assert.equal(await stored(), null);

    await load('relay');
    await control('grant').waitFor();
    await shot('ungranted');
    await act('grant');
    if (width !== 360) assert(await focused('revoke'));
    await act('revoke');
    if (width !== 360) assert(await focused('replay'));
    await act('replay');
    assert.match(await control('status').innerText(), /12 deliveries denied.*6 readings/);
    await control('hour').press('ArrowLeft');
    assert.match(await control('reading').innerText(), /10:00.*South denied/);
    await shot('denied');
    await roundTrip();
    assert.match(await lab.locator('svg').getAttribute('aria-label'), /No readings sent/);
    await act('grant'); await rebind();
    await act('grant'); await act('revoke'); await page.reload();
    await control('grant').waitFor();
    assert.equal(await control('replay').count(), 0);
    assert.equal(await stored(), null);

    await page.addInitScript(() => Object.defineProperty(window, 'sessionStorage', { get() { throw Error('blocked'); } }));
    await load('transform');
    await act('validate'); await act('activate');
    assert.match(await control('memory').innerText(), /unavailable/);
    assert.match(await lab.locator('.lab-art p').innerText(), /5 lobes/);
    await act('rollback'); await act('reset'); await page.reload();
    assert.match(await lab.locator('.lab-art p').innerText(), /9 lobes/);
    await page.close();
    console.log(`Labs passed: ${browser.version()}, ${width}px`);
  }
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
