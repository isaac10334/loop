/** Run with Node, PLAYWRIGHT_MODULE and a served DOCS_ORIGIN (including any base path). */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

if (!process.env.PLAYWRIGHT_MODULE) throw Error('Set PLAYWRIGHT_MODULE to an existing Playwright ESM module');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
const origin = (process.env.DOCS_ORIGIN ?? 'http://127.0.0.1:4320/loop').replace(/\/+$/, '') + '/';
const root = resolve(process.env.PRESS_CHECK_DIR ?? 'target/press-check', String(Date.now()));
await mkdir(root + '/temp', { recursive: true });
process.env.TEMP = process.env.TMP = root + '/temp';
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--disable-background-networking'] });
const receipt = { origin, chrome: browser.version(), checkedAt: new Date().toISOString(), checks: [], rgbaSha256: {}, shots: [], errors: [] };
const check = (ok, message) => { if (!ok) throw Error(message); receipt.checks.push(message); };
const shot = async (target, name) => {
  await target.screenshot({ path: `${root}/${name}.png`, animations: 'disabled' });
  receipt.shots.push(name);
};
const atRest = page => page.locator('[data-press][data-live]:not([aria-busy=true])').waitFor();
const button = (page, name) => page.locator('[data-press]').getByRole('button', { name });
const sheets = page => page.locator('[data-table] canvas[role=img]');
const transform = locator => locator.evaluate(el => {
  const t = getComputedStyle(el).transform;
  return t === 'none' ? new DOMMatrix().toString() : t;
});
const fits = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

const playground = `${origin}playground/?example=press`;
async function visit({ url = playground, failure, ...options } = {}) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, ...options });
  page.setDefaultTimeout(10000);
  page.on('pageerror', e => receipt.errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') receipt.errors.push(`${m.text()} ${m.location().url}`); });
  page.on('requestfailed', r => receipt.errors.push(`${r.failure()?.errorText} ${r.url()}`));
  page.on('response', r => { if (r.status() >= 400) receipt.errors.push(`${r.status()} ${r.url()}`); });
  if (failure === 'image') await page.route('**/press/machine/rams.webp', route => route.fulfill({ contentType: 'image/webp', body: 'corrupt' }));
  if (failure === 'canvas') await page.addInitScript(() => { HTMLCanvasElement.prototype.getContext = () => null; });
  await page.goto(url);
  if (!failure) await atRest(page);
  await page.evaluate(() => document.fonts.ready);
  return page;
}

// Compare real pixels, not state labels, encoded file sizes or platform-specific golden images.
async function pixels(canvas, name) {
  const hash = await canvas.evaluate(async el => {
    const bytes = el.getContext('2d').getImageData(0, 0, el.width, el.height).data;
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  });
  if (name) receipt.rgbaSha256[name] = hash;
  return hash;
}

// Start on the machine's actual circular hit areas, not on the text buttons.
async function pull(page, lever, reverse = false) {
  const part = page.locator(lever ? '.pass-palm' : '.pass-tray');
  const stage = page.locator('.press-stage');
  await stage.scrollIntoViewIfNeeded();
  const { x, y } = await button(page, lever ? /Print proof/i : /Swap/i).evaluate(el => {
    const anchor = el.closest('.press-dock') ?? el;
    const b = anchor.getBoundingClientRect(), ring = getComputedStyle(el, '::after');
    return { x: b.x + anchor.clientLeft + parseFloat(ring.left), y: b.y + anchor.clientTop + parseFloat(ring.top) };
  });
  const home = await transform(part), { width } = await stage.boundingBox();
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - .12 * width, y + .16 * width, { steps: 6 });
  check(await transform(part) !== home, `${lever ? 'lever' : 'tray'} follows the held pointer`);
  if (reverse) await page.mouse.move(x, y, { steps: 4 });
  else await shot(stage, lever ? 'lever-pulled' : 'screen-out');
  await page.mouse.up();
  await atRest(page);
  check(await transform(part) === home, 'mechanism returns home on release');
}

async function inspect(page, original) {
  const detail = page.locator('[data-detail] canvas');
  const act = async (name, status) => {
    await button(page, name).click();
    await atRest(page);
    const message = await page.locator('[data-message]').innerText();
    if (!status.test(message)) throw Error(`${name}: expected ${status}, got ${message}`);
    receipt.checks.push(`socket: ${message}`);
  };
  await act(/Open the press/i, /socket exposed/i);
  await button(page, /Inspect screen/i).click();
  check(await page.locator('.press-inside').evaluate(el => el === document.activeElement), 'inspect moves focus to the socket');
  await act(/v2 screen/i, /Refused.*2\.0\.0.*retained/i);
  check(await pixels(sheets(page).first()) === original, 'refusal preserves proof A');
  await act(/Read detail/i, /Denied.*halftone/i);
  check(!await detail.count(), 'denial exposes no detail');
  await act(/Grant wing/i, /Granted.*halftone/i);
  await act(/Read detail/i, /Read wing:01.*halftone/i);
  check(await detail.evaluate(el => {
    const image = document.querySelector('[data-table] canvas[role=img]');
    const crop = image.getContext('2d').getImageData(132, 194, 290, 232).data;
    return el.getContext('2d').getImageData(0, 0, el.width, el.height).data.every((v, i) => v === crop[i]);
  }), 'granted read shows the actual wing pixels');
  await shot(page.locator('.press-inside'), 'wing-read');
  await button(page, /^Vermilion$/i).click();
  await atRest(page);
  check(!await detail.count(), 'a changed exposure clears the old crop without silently reading again');
  await button(page, /Both inks/i).click();
  await atRest(page);
  await act(/Read detail/i, /Read wing/i);
  await act(/Revoke/i, /Revoked/i);
  await act(/Read detail/i, /Denied/i);
  check(!await detail.count(), 'revoke removes the wing and prevents another read');
  await act(/Grant wing/i, /Granted/i);
  await act(/Read detail/i, /Read wing/i);
  await pull(page, false);
  await act(/Read detail/i, /Denied.*engraving/i);
  check(!await detail.count() && await button(page, /Grant wing/i).isVisible(), 'swap clears the old crop and grant');
  await act(/Grant wing/i, /Granted.*engraving/i);
  await button(page, /Swap to halftone/i).click();
  const blocked = await page.locator('.press-inside').evaluate(el => {
    const revoke = el.querySelector('[data-loop-key=grant]');
    const read = el.querySelector('[data-loop-key=read]');
    const locked = revoke.getAttribute('aria-disabled') === 'true' && read.getAttribute('aria-disabled') === 'true';
    // Fire synthetic activation too: merely graying out the controls is insufficient.
    revoke.click(); read.click();
    return locked;
  });
  await atRest(page);
  check(blocked && !await detail.count() && await button(page,/Grant wing/i).isVisible(), 'Revoke and Read during a swap cannot grant access to the next service');
  await act(/Read detail/i, /Denied.*halftone/i);
  await act(/Swap to engraving/i, /Same moth/i);
  await act(/Close press/i, /ready/i);
}

async function magnify(page) {
  const image = sheets(page).first(), lens = page.locator('.magnifier').first();
  await image.scrollIntoViewIfNeeded();
  const { width, height } = await image.boundingBox();
  await image.click({ position: { x: width * .3, y: height * .4 } });
  await lens.waitFor();
  const start = await pixels(lens, 'loupe'), left = (await lens.boundingBox()).x;
  // Reconstruct the crop at the displayed location; allow fractional CSS positioning.
  check(await lens.evaluate(el => {
    const source = el.previousElementSibling, ref = document.createElement('canvas');
    ref.width = ref.height = el.width;
    const ctx = ref.getContext('2d');
    ctx.drawImage(source, parseFloat(el.style.left) * source.width / 100 - 60,
      parseFloat(el.style.top) * source.height / 100 - 60, 120, 120, 0, 0, ref.width, ref.height);
    const expected = ctx.getImageData(0, 0, ref.width, ref.height).data;
    const actual = el.getContext('2d').getImageData(0, 0, el.width, el.height).data;
    return actual.reduce((sum, v, i) => sum + Math.abs(v - expected[i]), 0) / actual.length < 2;
  }), 'loupe magnifies the pointed-to patch of the print');
  const companion = page.locator('.magnifier').nth(1);
  check(await companion.isVisible() && await companion.evaluate(el => el.style.left) === await lens.evaluate(el => el.style.left) &&
    await pixels(companion,'paired') !== start,'second lens compares the same coordinates on a different print');
  await shot(page.locator('#proofs'), 'compare-loupe');
  await page.keyboard.press('ArrowRight');
  check((await lens.boundingBox()).x > left && await pixels(lens, 'loupeMoved') !== start, 'arrow key moves and resamples the lens');
  await page.keyboard.press('Escape');
  check(!await lens.isVisible(), 'Escape dismisses the loupe');
}

async function cover() {
  const page = await visit({ url:origin });
  const sheet = page.locator('.pass-plane canvas');
  const a = await pixels(sheet);
  await page.context().setOffline(true);
  await page.evaluate(() => {
    window.pressOverflow = 0;
    function sample() {
      window.pressOverflow = Math.max(window.pressOverflow, document.documentElement.scrollWidth - innerWidth);
      window.pressFrame = requestAnimationFrame(sample);
    }
    sample();
  });
  await pull(page,true,true);
  check(await page.locator('[data-try]').innerText() === 'Playground →', 'cancel on home leaves no saved print');
  await pull(page,true);
  await pull(page,false);
  await button(page,/Print proof/i).press('Enter');
  await atRest(page);
  check(await page.evaluate(() => {
    cancelAnimationFrame(window.pressFrame);
    return window.pressOverflow === 0;
  }), 'camera layers stay inside the viewport throughout printing and swapping');
  const b = await pixels(sheet);
  check(a !== b && !await sheets(page).count(), 'offline home changes the actual print without mounting the editor');
  await page.context().setOffline(false);
  await page.getByRole('link',{ name:/View 2 prints/ }).click();
  await atRest(page);
  check(await pixels(sheets(page).first()) === b && await pixels(sheets(page).last()) === a, 'both home prints arrive in Playground unchanged');
  await page.close();
}

async function desktop() {
  const page = await visit({ permissions: ['clipboard-read', 'clipboard-write'] });
  const first = sheets(page).first(), paper = page.locator('.pass-plane canvas');
  const click = async name => { await button(page, name).click(); await atRest(page); };
  const count = async n => await sheets(page).count() === n && (await page.locator('[data-table] figcaption').first().innerText()).includes(`#${n}`);
  await page.context().setOffline(true);
  const a = await pixels(first, 'preview');
  check(await paper.isVisible() && await pixels(paper) === a && await fits(page), 'live machine shows the preview');
  await pull(page, true, true);
  check(!await page.locator('[data-drawer]').isVisible(), 'pulling back cancels without printing');
  await pull(page, true);
  check(await count(1) && await pixels(first, 'A') === a, 'one complete lever pull prints A');
  await inspect(page, a);
  await click(/Print proof/i);
  const b = await pixels(first, 'B');
  check(await count(2) && b !== a && b === await pixels(paper) && await pixels(sheets(page).nth(1)) === a, 'B differs; A remains unchanged');
  await magnify(page);
  await page.context().setOffline(false);
  await click(/Swap to halftone/i);
  await button(page, /Print proof/i).press('Enter');
  await atRest(page);
  check(await count(3) && await pixels(first, 'A-again') === a && await pixels(sheets(page).nth(1)) === b, 'keyboard reprint restores A and retains B');
  const slider = page.getByRole('slider', { name: /Vermilion register/i });
  await slider.press('End');
  await atRest(page);
  const shifted = await pixels(first, 'shifted');
  check(await slider.inputValue() === '6' && shifted !== a && await pixels(sheets(page).nth(1)) === a, 'shift changes preview only');
  await click(/^Align$/i);
  check(await slider.inputValue() === '0' && await pixels(first, 'aligned') === a, 'align restores the original pixels');
  await click(/^Petrol$/i);
  const petrol = await pixels(first, 'petrol');
  await click(/^Vermilion$/i);
  const vermilion = await pixels(first, 'vermilion');
  check(new Set([a, petrol, vermilion]).size === 3, 'each isolated plate differs from the other and their composite');
  await shot(page.locator('#proofs'), 'vermilion');
  await click(/Both inks/i);
  check(await pixels(first) === a, 'both inks restore the composite');
  await click(/Swap to engraving/i);
  await slider.press('Home');
  await atRest(page);
  const final = await pixels(first, 'share');
  const [download] = await Promise.all([page.waitForEvent('download'), click(/Save PNG/i)]);
  const png = await readFile(await download.path());
  receipt.pngSha256 = createHash('sha256').update(png).digest('hex');
  check(download.suggestedFilename() === 'nocturne-engraving-both--6.png' && png.readUInt32BE(16) === 1200 && png.readUInt32BE(20) === 960 &&
    png.equals(Buffer.from(await first.evaluate(el => el.toDataURL().split(',')[1]), 'base64')), 'download is the exact 1200×960 adjusted engraving');
  await writeFile(root + '/engraving.png', png);
  await click(/Copy recipe/i);
  const url = await page.evaluate(() => navigator.clipboard.readText());
  const query = 'screen=engraving&register=-6';
  check(url === `${playground}&${query}`, 'clipboard carries only the example, screen and registration');
  const fresh = await visit({ url });
  check(await sheets(fresh).count() === 1 && await pixels(sheets(fresh).first(), 'fresh') === final, 'fresh visitor gets identical pixels without the drawer');
  await fresh.close();
  await page.locator('[data-back]').click();
  await atRest(page);
  check(page.url() === `${origin}?${query}` && await pixels(paper) === final, 'home opens the same job');
  await page.goBack();
  await atRest(page);
  check(page.url() === url && await sheets(page).count() === 4 && await pixels(first) === final && await pixels(sheets(page).nth(2)) === b, 'browser Back retains the recipe and saved prints');
  await page.locator('[data-shop]').click();
  const play = page.getByRole('link', { name: /Open in Playground/i });
  await play.waitFor();
  check(page.url() === `${origin}marketplace/?example=press&${query}` && await page.getByRole('button', { name: 'Engraving', pressed: true }).isVisible(), 'Marketplace selects the shared screen');
  await play.click();
  await atRest(page);
  check(await pixels(first, 'marketplace') === final && await slider.inputValue() === '-6', 'Marketplace to Playground preserves the adjusted print');
  await page.locator('[data-back]').click();
  await atRest(page);
  check(page.url() === `${origin}?${query}` && await pixels(paper) === final, 'Back to homepage returns to the same proof');
  await page.locator('[data-try]').click();
  await atRest(page);
  check(page.url() === url && await pixels(first) === final && await pixels(sheets(page).nth(2)) === b, 'revisiting Playground retains the prior prints');
  await page.close();
}

async function mobile() {
  const page = await visit({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  await page.context().grantPermissions([]);
  const tap = async name => { await button(page, name).tap(); await atRest(page); };
  const stage = page.locator('.press-stage');
  await stage.scrollIntoViewIfNeeded();
  const motion = await stage.evaluateHandle(el => {
    const parts = [...el.querySelectorAll('.pass-palm, .pass-tray')];
    let frame, moved = false;
    function sample() {
      moved ||= parts.some(part => part.getBoundingClientRect().x !== el.getBoundingClientRect().x);
      frame = requestAnimationFrame(sample);
    }
    sample();
    return () => { cancelAnimationFrame(frame); return moved; };
  });
  await tap(/Print proof/i);
  await tap(/Swap to engraving/i);
  await tap(/Print proof/i);
  check(!await motion.evaluate(stop => stop()), 'reduced motion skips lever and tray travel');
  check(await fits(page) && await sheets(page).count() === 2 &&
    await pixels(sheets(page).first(), 'touchB') === receipt.rgbaSha256.B && await pixels(sheets(page).last(), 'touchA') === receipt.rgbaSha256.A,
    'touch reproduces both desktop prints without overflow');
  await shot(page, 'touch-press');
  const image = sheets(page).first(), lens = page.locator('.magnifier').first();
  await image.scrollIntoViewIfNeeded();
  const box = await image.boundingBox(), cdp = await page.context().newCDPSession(page);
  const touch = (type, u) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: u ? [{ x: box.x + u * box.width, y: box.y + box.height * .42 }] : [] });
  await touch('touchStart', .35);
  await lens.waitFor();
  const start = await pixels(lens);
  await touch('touchMove', .65);
  check(await lens.isVisible() && await pixels(lens) !== start, 'touch drag resamples the wing');
  await shot(page, 'touch-loupe');
  await touch('touchEnd');
  await tap(/Copy recipe/i);
  const field = page.getByRole('textbox', { name: /copy recipe link/i });
  check(await field.inputValue() === `${playground}&screen=engraving&register=0` && await field.evaluate(el => el.readOnly && document.activeElement === el && el.selectionStart === 0 && el.selectionEnd === el.value.length), 'denied clipboard offers a selected, read-only recipe');
  await tap(/^Reset$/i);
  check(!await field.isVisible() && await pixels(sheets(page).first()) === receipt.rgbaSha256.A, 'reset removes the stale link and restores A');
  await tap(/Clear drawer/i);
  check(await sheets(page).count() === 1 && !await page.locator('[data-drawer]').isVisible(), 'clearing the drawer leaves only the preview');
  await page.close();
}

async function fallback(failure) {
  const page = await visit({ failure });
  await page.locator('[data-message]').filter({ hasText: /still view.*canvas/i }).waitFor();
  const proof = page.locator('[data-table] img');
  await proof.scrollIntoViewIfNeeded();
  await proof.evaluate(el => el.decode());
  check(await page.locator('.press-poster').evaluate(el => el.checkVisibility() && el.naturalWidth > 0) && await proof.isVisible() &&
    !await button(page, /Print proof/i).isVisible() && await page.locator('[data-press] a[href*="quickstart"]').isVisible(),
    `missing ${failure} leaves a poster, proof and quickstart link, not inert controls`);
  if (failure === 'image') await shot(page.locator('.press-station'), 'still-view');
  await page.close();
}

try {
  await cover();
  await desktop();
  await mobile();
  await fallback('image');
  await fallback('canvas');
  check(!receipt.errors.length, 'no browser, network or console errors');
  console.log(`Optical Press: ${receipt.checks.length} checks passed; ${root}`);
} catch (error) {
  receipt.failure = String(error);
  console.error(`Failed after ${receipt.checks.length} checks; see ${root}/receipt.json`);
  throw error;
} finally {
  await browser.close();
  await writeFile(root + '/receipt.json', JSON.stringify(receipt, null, 2));
}
