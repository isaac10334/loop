// Node, preinstalled Chrome and PLAYWRIGHT_MODULE. No server, OS clipboard or external accounts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
const content = execFileSync('bun', ['build', fileURLToPath(new URL('trial.ts', import.meta.url)),
  '--target=browser', '--format=iife'], { encoding: 'utf8', maxBuffer: 8_000_000 });
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage({ hasTouch: true, viewport: { width: 960, height: 720 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', e => { errors.push(e.message); console.error(e.message); });
  await page.setContent('<!doctype html><meta charset="utf-8"><title>Notes test</title><main></main>');
  await page.addScriptTag({ content });
  const cdp = await page.context().newCDPSession(page);
  const press = key => page.keyboard.press(key);
  const editor = page.getByRole('textbox');
  const row = page.getByRole('option', { selected: true });
  const button = name => page.getByRole('button', { name, exact: true });
  const focused = async locator => assert(await locator.evaluate(node => node === document.activeElement && getComputedStyle(node).outlineStyle !== 'none'));
  const inspect = () => page.evaluate(() => trial.inspect());
  const receipt = { chrome: browser.version(), screenReader: 'Not run; Chrome AX tree only', composition: 'CDP, not OS IME' };
  const ax = async () => (await cdp.send('Accessibility.getFullAXTree')).nodes.filter(node => !node.ignored);
  const has = (node, name) => node.properties.some(p => p.name === name && p.value.value === true);
  const initial = await ax();
  assert(initial.some(n => n.role.value === 'listbox' && n.name.value === 'Notes'));
  assert(initial.some(n => n.role.value === 'option' && n.name.value === 'Field recording' && has(n, 'selected')));
  assert(initial.some(n => n.role.value === 'button' && n.name.value === 'Save' && has(n, 'disabled')));
  assert(initial.some(n => n.role.value === 'textbox' && n.name.value === 'Field recording'));
  await press('Tab'); await focused(row);
  await press('Tab'); await focused(button('Delete'));
  await press('Tab'); await focused(editor);
  await press('Shift+Tab'); await focused(button('Delete'));
  await press('Shift+Tab'); await focused(row);
  await press('ArrowDown'); assert.equal(await row.textContent(), 'Bridge variations');
  await press('Enter'); await focused(editor);
  const original = await editor.inputValue();
  await press('Control+End'); await page.keyboard.type(' Take 2');
  await press('Control+z'); assert.notEqual(await editor.inputValue(), original + ' Take 2');
  await press('Control+Shift+z'); assert.equal(await editor.inputValue(), original + ' Take 2');
  await press('Control+s'); await page.getByText('Saved · revision 1').waitFor();
  const saved = await ax();
  assert(saved.some(n => n.role.value === 'status' && n.properties.some(p => p.name === 'live' && p.value.value === 'polite')));
  assert(saved.some(n => n.role.value === 'StaticText' && n.name.value === 'Saved · revision 1'));
  await press('Escape'); await focused(row);
  await press('Control+z'); assert.equal(await editor.inputValue(), original);
  await press('Control+Shift+z'); assert.equal(await editor.inputValue(), original + ' Take 2');
  await press('ArrowUp'); await press('ArrowDown'); await press('Enter');
  assert.equal(await editor.inputValue(), original + ' Take 2');
  await editor.evaluate(node => node.setSelectionRange(1, 6, 'backward'));
  const stats = await page.evaluate(() => {
    const watcher = new MutationObserver(() => {});
    watcher.observe(document.querySelector('textarea').parentNode, { subtree: true, attributes: true, childList: true, characterData: true });
    const stream = trial.burst();
    const mutations = watcher.takeRecords().length;
    watcher.disconnect(); return { stream, mutations };
  });
  assert.equal(stats.mutations, 0);
  assert.equal(stats.stream.buffered, 1);
  await page.getByText('Activity 9999').waitFor();
  await page.evaluate(() => trial.unrelated());
  assert.deepEqual(await editor.evaluate(n => [n.selectionStart, n.selectionEnd, n.selectionDirection]), [1, 6, 'backward']);
  await press('Control+End');
  await cdp.send('Input.imeSetComposition', { text: '東京', selectionStart: 2, selectionEnd: 2 });
  const during = await editor.evaluate(node => ['s', 'Escape'].map(key => node.dispatchEvent(new KeyboardEvent('keydown', {
    key, ctrlKey: key === 's', bubbles: true, cancelable: true, isComposing: true,
  }))));
  assert.deepEqual(during, [true, true]);
  await focused(editor);
  await page.evaluate(() => trial.unrelated());
  assert((await editor.inputValue()).endsWith('東京'));
  await cdp.send('Input.insertText', { text: '東京都' });
  assert((await editor.inputValue()).endsWith('東京都'));
  await page.evaluate(() => trial.deny(true));
  await press('Control+s'); await page.getByText('Action refused. Draft retained.').waitFor();
  assert((await editor.inputValue()).endsWith('東京都'));
  await page.evaluate(() => trial.deny(false));
  await button('Save').click(); await page.getByText('Saved · revision 6').waitFor();
  await press('Escape'); await press('Tab'); await focused(button('Undo'));
  await press('Tab'); await focused(button('Delete')); await press('Enter'); await focused(row);
  assert.equal(await row.textContent(), 'Session checklist');
  await button('Undo').click(); assert.equal(await row.textContent(), 'Bridge variations');
  await page.getByRole('option', { name: 'Field recording' }).tap();
  assert.equal(await row.textContent(), 'Field recording');
  await page.getByRole('option', { name: 'Bridge variations' }).click();
  assert((await editor.inputValue()).endsWith('東京都'));
  // Insert multiline text through the browser editing command; don't read or replace the user's clipboard.
  await editor.focus(); await press('Control+End');
  receipt.paste = 'Synthetic insertFromPaste; no system clipboard';
  await editor.evaluate(node => {
    const data = 'Pasted text';
    node.setRangeText(data, node.selectionStart, node.selectionEnd, 'end');
    node.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste', bubbles: true, data }));
  });
  await page.evaluate(() => trial.unrelated());
  assert((await editor.inputValue()).endsWith('Pasted text'));
  const long = '\nSecond line. '.repeat(1500);
  await page.keyboard.insertText(long);
  await page.evaluate(() => trial.unrelated());
  assert((await editor.inputValue()).endsWith(long));
  assert(await editor.evaluate(n => n.scrollHeight > n.clientHeight && n.scrollTop > 0));
  receipt.layout = [];
  for (const [width, scale] of [[960, 1], [360, 1], [960, 1.5], [960, 2]]) {
    await page.setViewportSize({ width, height: 720 });
    const result = await page.evaluate(scale => {
      document.body.style.zoom = String(scale);
      const after = document.querySelector('textarea').getBoundingClientRect();
      const before = document.querySelector('[role=listbox]').getBoundingClientRect();
      return { stacked: after.x < before.right, fits: [...document.querySelectorAll('button,textarea')].every(n => {
        const r = n.getBoundingClientRect(); return r.x >= 0 && r.right <= innerWidth;
      }) };
    }, scale);
    assert(result.fits); assert.equal(result.stacked, width / scale < 576);
    receipt.layout.push({ width, cssZoom: scale, ...result });
  }
  receipt.before = await inspect();
  assert.equal(receipt.before.stream.coalesced, 9999);
  assert.equal(receipt.before.stream.stale, 1);
  assert.equal(receipt.before.stream.applied, 1);
  await page.evaluate(() => trial.remount());
  await page.getByRole('option', { name: 'Bridge variations' }).click();
  assert((await editor.inputValue()).endsWith('東京都'));
  await page.evaluate(() => trial.dispose());
  receipt.after = await inspect();
  assert.equal(receipt.after.unsubscribed, 2); assert.equal(receipt.after.stops, 2);
  assert.equal(receipt.after.listeners, 0); assert.equal(receipt.after.stream.buffered, 0);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify(receipt));
} finally { await browser.close(); }
