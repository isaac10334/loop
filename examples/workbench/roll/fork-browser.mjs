// Run like browser.mjs. This is a fresh, offline browser context.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launch, rollPage } from './chrome.mjs';

const out = process.argv[2];
const browser = await launch(out);
try {
  const { page, errors, origin } = await rollPage(browser, 1);
  page.setDefaultTimeout(5000);
  await page.goto(origin);
  await page.evaluate(() => import('/roll/browser-fixture.js'));
  const before = await page.evaluate(() => rollTest.doc.state);
  const inspect = (actor) => page.locator(`[data-user=${actor}] [data-note=n1]`).press('F2');
  const click = (name) => page.locator(`[data-${name}]`).click();
  const threshold = page.locator('[name=threshold]');
  const text = page.locator('[data-profile-json]');
  const proposal = page.locator('[data-proposal]');
  const conflict = page.locator('[data-conflict]');
  await inspect('A');
  await page.getByText('Fork a personal preset', { exact: true }).click();
  await click('preset');
  assert.equal(await threshold.inputValue(), '4');
  // The selected lane overrides the editor. A threshold-only proposal must
  // not turn unrelated notes into velocity controls.
  await page.locator('[data-user=A] [data-note=n2]').press('F2');
  assert.equal(await page.inputValue('[name=action]'), 'velocity');
  await page.selectOption('[name=scope]', 'editor');
  assert.equal(await page.inputValue('[name=action]'), 'move');
  assert.equal(await threshold.inputValue(), '4');
  assert.match(await page.textContent('.rr-example'), /Still using region\/64\/body/);
  await inspect('A');
  await threshold.fill('9');
  const manual = await page.textContent('.rr-patch');
  await threshold.press('Escape');
  assert.equal(await threshold.inputValue(), '4');
  await page.getByText('Typed proposal', { exact: true }).click();
  await proposal.fill('set drag threshold to 9 pixels');
  await click('propose');
  assert.equal(await page.textContent('.rr-patch'), manual);
  assert.doesNotMatch(await page.textContent('[data-before]'), /cancelled/);
  assert.match(await page.textContent('[data-after]'), /5 px: move: cancelled · threshold/);
  await click('apply');
  await click('upstream');
  assert(await conflict.isVisible());
  assert.equal(await threshold.inputValue(), '9');
  await page.screenshot({ path: join(out, 'conflict.png'), fullPage: true });
  await click('take');
  assert.equal(await threshold.inputValue(), '7');
  await click('profile-undo');
  assert(await conflict.isVisible());
  assert.equal(await threshold.inputValue(), '9');
  await click('keep');
  assert(await conflict.isHidden());
  await click('export');
  const saved = await text.inputValue();
  await inspect('B');
  assert.equal(await threshold.inputValue(), '3');
  assert.equal(await text.inputValue(), '');
  assert.equal(await proposal.inputValue(), '');
  await text.fill(saved);
  await click('import');
  assert.match(await page.textContent('[data-local]'), /Invalid/);
  assert.equal(await page.evaluate(() => localStorage.getItem('loop.workbench.roll.v1:B')), null);
  await inspect('A');
  await click('reset');
  await text.fill(saved);
  await click('import');
  await page.evaluate(() => rollTest.remount());
  await inspect('A');
  assert.equal(await threshold.inputValue(), '9');
  assert.deepEqual(await page.evaluate(() => rollTest.doc.state), before);
  assert.equal(await page.evaluate(() => rollTest.doc.head), 0);
  assert.deepEqual(errors, []);
  writeFileSync(join(out, 'fork.json'), JSON.stringify({ chrome: browser.version(), profile: JSON.parse(saved), head: 0 }));
} finally {
  await browser.close();
}
