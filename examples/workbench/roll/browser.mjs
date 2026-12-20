// Run with Node, a disposable output directory, installed Chrome and PLAYWRIGHT_MODULE.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const out = process.argv[2];
assert(out, 'Pass a disposable evidence directory');
const entry = fileURLToPath(new URL('./browser-fixture.ts', import.meta.url));
execFileSync('bun', ['build', entry, '--target=browser', '--format=iife', '--outdir', out], { stdio: 'inherit' });
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
const browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true });
const receipts = [];
try {
  for (const deviceScaleFactor of [1, 1.5, 2]) {
    const page = await browser.newPage({ viewport: { width: 1216, height: 880 }, deviceScaleFactor, offline: true });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    // Give localStorage a real origin without contacting a server.
    const origin = 'https://roll.test/';
    await page.route('**/*', route => route.request().url() === origin
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset=utf-8><title>Shared roll</title><main></main>' })
      : route.abort());
    const open = async () => {
      await page.goto(origin);
      await page.addStyleTag({ content: readFileSync(join(out, 'browser-fixture.css'), 'utf8') });
      await page.addScriptTag({ content: readFileSync(join(out, 'browser-fixture.js'), 'utf8') });
    };
    const remount = () => page.evaluate(() => rollTest.remount());
    await open();
    const state = () => page.evaluate(() => ({ head: rollTest.doc.head, notes: rollTest.doc.state.notes }));
    const note = async id => (await state()).notes.find(n => n.id === id);
    const status = () => page.locator('.rr-status').textContent();
    const prefs = actor => page.evaluate(actor => localStorage.getItem(`loop.workbench.roll.v1:${actor}`), actor);
    const replay = async index => {
      const before = await state(), saved = [await prefs('A'), await prefs('B')];
      await page.click('.rr-history summary');
      await page.selectOption('[data-trace]', { index });
      await page.click('[data-replay]');
      const result = {
        input: await page.innerText('[data-observed]'), captured: await page.innerText('[data-captured]'),
        current: await page.innerText('[data-current]'),
      };
      if (deviceScaleFactor === 1 && index === 1) await page.screenshot({ path: join(out, 'replay.png'), fullPage: true });
      await page.click('.rr-history summary');
      assert.deepEqual(await state(), before);
      assert.deepEqual([await prefs('A'), await prefs('B')], saved);
      return result;
    };
    const point = async (selector, inset) => {
      const box = await page.locator(selector).boundingBox();
      return [box.x + (inset === undefined ? box.width / 2 : inset < 0 ? box.width + inset : inset), box.y + box.height / 2];
    };
    const down = async ([x, y]) => { await page.mouse.move(x, y); await page.mouse.down(); };
    const drag = async (selector, dx, dy, inset) => {
      const [x, y] = await point(selector, inset);
      await down([x, y]);
      await page.mouse.move(x + dx, y + dy);
      await page.mouse.up();
    };
    const a = '[data-user=A] ', b = '[data-user=B] ', n1 = '[data-note=n1]', n2 = '[data-note=n2]';
    if (deviceScaleFactor === 1) await page.screenshot({ path: join(out, 'roll.png') });
    await drag(a + n2, 44, -12);
    assert.equal((await note('n2')).velocity, 102);
    await drag(b + n2, 44, -12);
    assert.equal((await note('n2')).start, 10);
    await page.locator(a + '[data-undo]').click();
    assert.deepEqual(await note('n2'), { id: 'n2', start: 10, length: 2, pitch: 64, velocity: 90 });
    await page.locator(a + n2).click({ button: 'right' });
    await page.selectOption('[name=action]', 'move');
    assert.match(await page.textContent('[data-before]'), /velocity/);
    assert.match(await page.textContent('[data-after]'), /move/);
    assert.equal((await state()).head, 3);
    const beforeApply = await state();
    await page.selectOption('[name=anchor]', 'Center');
    await page.click('[data-apply]');
    await remount();
    assert.equal(await page.inputValue('[name=action]'), 'move');
    assert.equal(await page.inputValue('[name=anchor]'), 'Center');
    assert.deepEqual(await state(), beforeApply);
    await page.locator(b + n2).press('F2');
    assert.equal(await page.inputValue('[name=anchor]'), 'Pointer');
    await drag(a + n2, 44, -12);
    assert.equal((await note('n2')).start, 11);
    await page.click('[data-inherit]');
    await drag(a + n2, 0, -4);
    assert.equal((await note('n2')).velocity, 94);
    // The earlier motion started at 10, v90; the song is now at 11, v94. Replay both profiles on the old base.
    const comparison = await replay(1);
    assert.match(comparison.input, /base 3 .*release at head 3/);
    assert.equal(comparison.captured, 'object/n2/body → move · 11 + 2 · v90');
    assert.equal(comparison.current, 'region/64/body → velocity · 10 + 2 · v102');
    assert.equal(await prefs('B'), null);
    // Inheriting a single rule preserves the chosen zoom anchor. Restore pointer zoom for the drag below.
    assert.equal(await page.inputValue('[name=anchor]'), 'Center');
    await page.click('[data-reset]');
    assert.equal(await page.inputValue('[name=anchor]'), 'Pointer');
    const [x, y] = await point(a + n1, -3);
    await down([x, y]);
    await page.mouse.move(x + 2, y);
    assert.equal(await page.isVisible(a + '.rr-ghost'), false);
    await page.mouse.move(x + 3, y);
    assert.equal(await page.isVisible(a + '.rr-ghost'), true);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.equal((await state()).head, 5);
    await page.locator(a + n1).press('ArrowRight');
    assert.equal((await note('n1')).start, 4);
    await down(await point(a + n1));
    await page.mouse.move(x + 95, y - 9);
    // Retune A after the threshold, while its original move gesture is still captured.
    await page.selectOption('[name=action]', 'velocity');
    await page.locator('[data-apply]').press('Enter');
    assert.equal((await state()).head, 6);
    // Keep A's physical pointer captured while B uses its own focused keyboard editor.
    await page.locator(b + n1).press('Alt+ArrowUp');
    await page.mouse.up();
    assert.match(await status(), /Stale.*base 6.*head 7/);
    assert.equal((await note('n1')).start, 4);
    assert.equal((await note('n1')).velocity, 82);
    const stale = await replay(0);
    assert.match(stale.input, /base 6 .*release at head 7/);
    assert.match(stale.captured, /move: stale draft .*v81/);
    assert.match(stale.current, /velocity: stale draft .*v90/);
    await remount();
    await page.locator(b + n1).press('F2');
    assert.equal(await page.inputValue('[name=action]'), 'move');
    await page.locator(a + n1).press('F2');
    assert.equal(await page.inputValue('[name=action]'), 'velocity');
    await page.click('[data-restore]');
    await page.click(a + '[data-undo]');
    assert.equal((await note('n1')).velocity, 82);
    assert.equal((await note('n1')).start, 3);
    await down(await point(a + n1));
    await page.mouse.move(...await point(b + n2));
    await page.mouse.up();
    assert.match(await status(), /copy only/);
    assert.equal((await state()).head, 8);
    await page.click('[data-copy]');
    assert.equal((await state()).notes.length, 8);
    await page.check('[data-hear]');
    await drag(a + '[data-dial]', 0, -7);
    assert.equal((await note('n1')).velocity, 89);
    await page.click('[data-play]');
    await page.waitForFunction(() => document.querySelector('.rr-playhead').style.transform !== 'translateX(0px)');
    await page.click('[data-play]');
    assert.equal(await page.isVisible(a + '.rr-playhead'), false);
    await down(await point(a + n1, -3));
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -100);
    await page.keyboard.up('Control');
    await page.waitForFunction(() => document.querySelector('.rr-grid').style.getPropertyValue('--unit') === '55px');
    await page.mouse.move(x + 55, y);
    await page.mouse.up();
    assert.equal((await note('n1')).length, 3);
    // A delayed confirmation must not add a note on a newer document.
    await page.click(a + '[data-send]');
    await page.locator(b + n1).press('Alt+ArrowUp');
    await page.click('[data-copy]');
    await page.waitForFunction(() => document.querySelector('.rr-status').textContent.includes('E_STALE_HEAD'));
    assert.equal((await state()).notes.length, 8);
    // Matching move policies produce one atomic command, never a delete/add pair.
    await page.selectOption(a + '[data-transfer]', 'Move');
    await down(await point(a + n1));
    await page.mouse.move(...await point(b + '[data-note=n3]'));
    await page.mouse.up();
    assert.equal((await state()).head, 13);
    assert.equal((await note('n1')).pitch, 67);
    assert.equal((await state()).notes.length, 8);
    await page.click(a + '[data-undo]');
    assert.equal((await note('n1')).pitch, 60);
    // Let the browser deliver real capture loss; its delayed pointerup must be inert.
    await down(await point(a + n1));
    await page.mouse.move(x + 120, y);
    await page.locator(a + n1).evaluate(el => el.releasePointerCapture(1));
    await page.mouse.move(x + 130, y);
    await page.mouse.up();
    assert.match(await status(), /lost-capture/);
    assert.equal((await state()).head, 14);
    // Keep a short edge captured across the region and scroll under a stationary hand.
    const short = await point(a + '[data-note=n4]', -2);
    const scroll = page.locator(a + '.rr-scroll');
    const left = await scroll.evaluate(el => el.scrollLeft);
    const bounds = await scroll.boundingBox();
    await down(short);
    await page.mouse.move(bounds.x + bounds.width - 7, short[1]);
    await page.waitForFunction(old => document.querySelector('.rr-scroll').scrollLeft > old + 10, left);
    assert.match(await status(), /resize/);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.equal((await state()).head, 14);
    assert.equal((await note('n4')).length, 0.25);
    const before = await state();
    await remount();
    assert.equal(await page.locator('[data-trace] option').count(), 0);
    // Change two A rules and one B rule. Restoring one A rule must preserve both others.
    await page.locator(b + n2).press('F2');
    await page.selectOption('[name=action]', 'disabled');
    await page.click('[data-apply]');
    const savedB = await prefs('B');
    await page.locator(a + n2).press('F2');
    await page.selectOption('[name=action]', 'move');
    await page.click('[data-apply]');
    await page.selectOption('[name=part]', 'right');
    await page.fill('[name=grab]', '14');
    await page.click('[data-apply]');
    await page.selectOption('[name=part]', 'body');
    await page.click('[data-restore]');
    await remount();
    assert.equal(await page.inputValue('[name=action]'), 'velocity');
    await page.selectOption('[name=part]', 'right');
    assert.equal(await page.inputValue('[name=grab]'), '14');
    assert.equal(JSON.parse(await prefs('A')).patches.length, 1);
    assert.equal(await prefs('B'), savedB);
    await page.evaluate(() => rollTest.view.dispose());
    assert.equal(await page.locator('.rr').count(), 0);
    assert.deepEqual(await state(), before);
    // A new JS realm and fresh test document, same origin. Only personal settings survive navigation.
    await open();
    const fresh = await state();
    await page.selectOption('[name=part]', 'right');
    assert.equal(await page.inputValue('[name=grab]'), '14');
    await page.evaluate(() => {
      const key = 'loop.workbench.roll.v1:A';
      const corrupt = JSON.parse(localStorage.getItem(key));
      corrupt.patches[0].action = 'unsupported';
      localStorage.setItem(key, JSON.stringify(corrupt));
      rollTest.remount();
    });
    const recovery = await page.innerText('[data-local]');
    assert.match(recovery, /Invalid saved controls/);
    await page.selectOption('[name=part]', 'right');
    assert.equal(await page.inputValue('[name=grab]'), '8');
    await page.click('[data-reset]');
    await remount();
    assert.equal(await page.isVisible('[data-local]'), false);
    await page.locator(b + n2).press('F2');
    assert.equal(await page.inputValue('[name=action]'), 'disabled');
    await drag(b + n2, 44, -12);
    assert.match(await status(), /B · disabled/);
    assert.equal(await prefs('B'), savedB);
    assert.deepEqual(await state(), fresh);
    await page.evaluate(() => rollTest.view.dispose());
    assert.deepEqual(errors, []);
    receipts.push({ deviceScaleFactor, head: before.head, notes: before.notes.length, comparison, stale, recovery, errors });
    await page.close();
  }
  const result = { chrome: browser.version(), receipts };
  writeFileSync(join(out, 'receipt.json'), JSON.stringify(result, null, 2));
  console.log(result);
} finally { await browser.close(); }
