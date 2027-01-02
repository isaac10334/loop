/** Run against local Pages and an empty loopback desk fixture. Use a private PROOF directory. */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
const proof = resolve(process.env.PROOF);
await mkdir(proof, { recursive: true });
const site = new URL('marketplace/', process.env.DOCS_ORIGIN ?? 'http://127.0.0.1:3098/loop/');
const desk = new URL(process.env.DESK_ORIGIN ?? 'http://localhost:18555/');
for (const url of [site, desk]) assert(['127.0.0.1', 'localhost'].includes(url.hostname));
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
try {
  for (const width of [390, 1440]) for (const [host, url] of Object.entries({ site, desk })) {
    const viewport = { width, height: width === 390 ? 844 : 960 };
    const context = await browser.newContext({
      viewport, hasTouch: width === 390,
      recordVideo: process.env.VIDEO === '1' ? { dir: proof, size: viewport } : undefined,
    });
    const page = await context.newPage();
    const errors = [];
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const request = route.request();
      if (request.method() === 'GET' && new URL(request.url()).origin === url.origin) return route.continue();
      errors.push(request.url());
      return route.abort();
    });
    const dialog = page.locator('.appearance-dialog');
    const config = page.locator('.interaction-dialog');
    const slider = dialog.locator('[role=slider][aria-label="Gear angle"]');
    const practice = config.getByRole('slider', { name: 'Practice Gear angle' });
    const button = (parent, name) => parent.getByRole('button', { name, exact: true });
    const configure = () => button(dialog, 'Configure interaction here').press('Enter');
    const value = async (control = slider) => Number(await control.getAttribute('aria-valuenow'));
    const shot = label => page.screenshot({ path: resolve(proof, `${host}-${width}-${label}.png`) });
    const fits = async panel => assert(await panel.evaluate(el =>
      el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth));
    const journal = () => page.evaluate(host => localStorage.getItem(`loop-${host}-appearance-v1`), host);
    const profiles = () => page.evaluate(() => Object.keys(localStorage).filter(k => k.includes('-interaction-v1:')));
    const center = async () => {
      const thumb = slider.locator('[data-thumb]');
      await thumb.scrollIntoViewIfNeeded();
      const { x, y, width, height } = await thumb.boundingBox();
      return { x: x + width / 2, y: y + height / 2 };
    };
    const pressThumb = async () => {
      const { x, y } = await center();
      await page.mouse.move(x, y);
      await page.mouse.down();
      return { x, y };
    };
    const sink = () => slider.evaluate(el => el.style.getPropertyValue('--resin-sink'));
    await page.goto(url.href);
    await page.locator('.appearance-launch').click();
    await button(dialog, 'Resin').waitFor();
    await fits(dialog);
    await shot('before');
    await button(dialog, 'Resin').click();
    assert.equal(await journal(), null);
    await button(dialog, 'Install Resin').click();
    await page.locator('html[data-loop-palette=resin]').waitFor();
    const feel = name => dialog.getByRole('radio', { name, exact: true });
    assert(await feel('Crisp').isChecked());
    await feel('Soft').check();
    const original = await journal();
    assert(original);
    await button(dialog, 'Close appearance').click();
    await page.locator('.appearance-launch').scrollIntoViewIfNeeded();
    await shot('host');
    await page.locator('.appearance-launch').click();
    const { x, y } = await pressThumb();
    await page.waitForFunction(() => parseFloat(document.querySelector('.appearance-dialog [data-scrub]')
      .style.getPropertyValue('--resin-sink')) > 0);
    await page.waitForTimeout(450);
    assert(parseFloat(await sink()) > 2 && parseFloat(await sink()) <= 3);
    await page.mouse.move(x + 45, y, { steps: 15 });
    assert(await value() > 180);
    await shot('drag');
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert(await dialog.isVisible());
    assert.equal(await value(), 180);
    const again = await pressThumb();
    await page.mouse.move(again.x - 35, again.y, { steps: 12 });
    await page.mouse.up();
    assert(await value() < 180);
    await page.waitForTimeout(750);
    assert.equal(await sink(), '');
    // Count only frames requested by the host during a settled interval.
    const requests = await page.evaluate(async () => {
      const frame = window.requestAnimationFrame;
      let count = 0;
      window.requestAnimationFrame = callback => { count++; return frame.call(window, callback); };
      await new Promise(resolve => setTimeout(resolve, 300));
      window.requestAnimationFrame = frame;
      return count;
    });
    assert.equal(requests, 0);
    if (width === 390) {
      assert(await page.evaluate(() => matchMedia('(pointer: coarse)').matches));
      const touch = await context.newCDPSession(page);
      const start = await center();
      const before = await value();
      const dispatch = (type, touchPoints) => touch.send('Input.dispatchTouchEvent', { type, touchPoints });
      await dispatch('touchStart', [start]);
      await dispatch('touchMove', [{ ...start, x: start.x + 50 }]);
      await dispatch('touchEnd', []);
      assert(await value() > before);
      await touch.detach();
    }

    const prior = await value();
    await configure();
    await fits(config);
    await config.getByLabel('Drag threshold').fill('9');
    await config.getByLabel('Hit width').fill('60');
    await config.getByLabel('Snap step').fill('12');
    await practice.press('Home');
    const copy = await value(practice);
    await practice.press('ArrowRight');
    assert.equal(await value(practice), copy + 12);
    assert.equal(await value(), prior);
    assert.deepEqual(await profiles(), []);
    await shot('practice');
    await button(config, 'Apply locally').click();
    assert.equal((await profiles()).length, 1);
    assert((await profiles())[0].startsWith(`loop-${host}-interaction-v1:`));
    assert.equal(await journal(), original);
    await button(config, 'Close').click();
    await page.reload();
    await page.locator('html[data-loop-palette=resin]').waitFor();
    await page.locator('.appearance-launch').press('Enter');
    assert(await feel('Soft').isChecked());
    await slider.press('ArrowRight');
    assert.equal(await value(), 192);
    await slider.press('Shift+ArrowRight');
    assert.equal(await value(), 193);
    await configure();
    await button(config, 'Undo').click();
    assert.deepEqual(await profiles(), []);
    await config.getByLabel('Snap step').fill('6');
    await button(config, 'Apply locally').click();
    await button(config, 'Reset').click();
    await button(config, 'Close').click();
    assert.deepEqual(await profiles(), []);
    assert.equal(await journal(), original);
    await slider.press('ArrowRight');
    assert.equal(await value(), 194);

    await feel('Crisp').check();
    await pressThumb();
    await page.waitForTimeout(450);
    assert(parseFloat(await sink()) > 0 && parseFloat(await sink()) < 2);
    await page.mouse.up();
    for (const mode of ['off', 'reduce']) {
      if (mode === 'off') await feel('Off').check();
      else {
        await feel('Soft').check();
        await page.emulateMedia({ reducedMotion: 'reduce' });
      }
      await pressThumb();
      await page.waitForTimeout(120);
      assert.equal(await sink(), '');
      await page.mouse.up();
    }
    if (host === 'site') {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await button(dialog, 'Close appearance').click();
      await button(page, 'Notes editor').click();
      await button(page, 'Fork in Playground').click();
      const zoom = page.getByRole('slider', { name: 'Text zoom', exact: true });
      const editor = page.getByLabel('Playground Source');
      const source = await editor.inputValue();
      const fontSize = () => editor.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
      const initial = await fontSize();
      await page.locator('.market-desk .scrub-control button').click();
      await config.getByLabel('Snap step').fill('10');
      await button(config, 'Apply locally').click();
      await button(config, 'Close').click();
      await zoom.press('ArrowRight');
      assert.equal(await value(zoom), 110);
      assert(await fontSize() > initial);
      assert.equal(await editor.inputValue(), source);
      await zoom.evaluate(el => el.scrollIntoView({ block: 'center' }));
      const check = page.getByRole('button', { name: 'Check & compare' });
      assert(await check.evaluate(el => getComputedStyle(el).getPropertyValue('--resin-face')));
      await shot('market-editor');
      await page.goto(new URL('../playground/?example=author', site).href);
      const standalone = await fontSize();
      await zoom.press('ArrowRight');
      assert.equal(await value(zoom), 110);
      assert(await fontSize() > standalone);
      assert.equal(await editor.inputValue(), source);
      await zoom.evaluate(el => el.scrollIntoView({ block: 'center' }));
      await shot('editor');
      await page.locator('.appearance-launch').click();
      await slider.press('ArrowRight');
      assert.equal(await value(), 181);
      assert.equal(await journal(), original);
    }
    await button(dialog, 'Revert theme').click();
    await page.locator('html[data-loop-palette]').waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    const video = page.video();
    await context.close();
    if (video) {
      await video.saveAs(resolve(proof, `${host}-${width}.webm`));
      await video.delete();
    }
    console.log(host, width, 'passed, idle frames requested:', requests);
  }
} finally { await browser.close(); }
