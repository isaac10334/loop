// Actual Chrome driver. Optional PLAYWRIGHT_MODULE selects an already-installed public Playwright entry.
import { writeFile, readFile, mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
const [originA, originB, output] = process.argv.slice(2);
const modulePath = process.env.PLAYWRIGHT_MODULE ?? 'C:/Users/ijhar/Desktop/deepseek-harness/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/index.mjs';
const { chromium } = await import(pathToFileURL(modulePath).href);
const temporary = join(output, 'chrome-temp'); await mkdir(temporary, { recursive: true });
process.env.TEMP = temporary; process.env.TMP = temporary;
const context = await chromium.launchPersistentContext(join(output, 'chrome-profile'), { executablePath: process.env.CHROME_EXECUTABLE ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: process.env.LOOP_HEADED !== '1', downloadsPath: temporary, args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
const errors = [], logs = [];
const watch = page => { page.on('pageerror', e => errors.push(String(e))); page.on('console', m => logs.push(m.type()+': '+m.text())); };
const receipt = { browser: context.browser()?.version(), origins: [originA, originB], output, build: JSON.parse(await readFile(join(output,'build-receipt.json'),'utf8')), tests: [], errors, logs };
try {
  const a = await context.newPage(), b = await context.newPage(); watch(a); watch(b);
  for (const [page, origin] of [[a, originA], [b, originB]]) {
    await page.goto(origin);
    await page.waitForFunction(() => !!globalThis.acceptance);
    const result = await page.evaluate(() => globalThis.acceptance.boot());
    if (!result.plan?.planId || (page === b && result.plan.planId !== receipt.tests[0].plan.planId)) throw Error('HK1 relocation mismatch');
    receipt.tests.push({ name: 'browser-hk1', ...result });
  }
  await a.getByRole('button', { name: 'Increment', exact: true }).click();
  await a.waitForFunction(() => globalThis.acceptance.count() === 1);
  await b.getByRole('button', { name: 'Increment', exact: true }).focus();
  await b.keyboard.press('Enter'); await b.waitForFunction(() => globalThis.acceptance.count() === 1);
  const cleanupA = await a.evaluate(() => globalThis.acceptance.stop());
  await b.getByRole('button', { name: 'Increment', exact: true }).click(); await b.waitForFunction(() => globalThis.acceptance.count() === 2);
  if (await a.locator('#app').textContent() !== '') throw Error('A surface retained after stop');
  receipt.tests.push({ name: 'two-launches-stopA-leavesB-relocated-static', pointerA: 1, keyboardB: 1, afterStopB: 2, cleanupA });
  receipt.tests.push({ name: 'safe-semantic-dom', ...await b.evaluate(() => globalThis.acceptance.domChecks()) });
  await b.evaluate(() => globalThis.acceptance.rangeStart());
  const slider = b.getByRole('slider', { name: 'Hours', exact: true });
  const nextRangeEvent = () => b.evaluate(() => Promise.race([
    globalThis.acceptance.rangeEvent(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Missing range change event')), 3000)),
  ]));
  await slider.press('ArrowRight');
  const keyboard = await nextRangeEvent();
  const { width, height } = await slider.boundingBox();
  await slider.click({ position: { x: Math.floor(width * 0.8), y: Math.floor(height / 2) } });
  const pointer = await nextRangeEvent();
  for (const [event, sequence] of [[keyboard, 1], [pointer, 2]]) {
    if (event.key !== 'hours' || event.type !== 'change' || event.revision !== 1 ||
        event.sequence !== sequence || !Number.isInteger(event.value) || event.value < 0 || event.value > 24) {
      throw new Error('Invalid native range change: ' + JSON.stringify(event));
    }
  }
  if (keyboard.value !== 7 || pointer.value <= keyboard.value) throw new Error('Keyboard or pointer did not move the slider');
  await b.locator('[data-loop-key="hours-panel"]').screenshot({
    path: join(output, 'semantic-range.png'),
    style: '[data-loop-key="hours-panel"] { width: fit-content; padding: 8px; }',
  });
  await b.evaluate(() => globalThis.acceptance.rangeStop());
  receipt.tests.push({ name: 'semantic-range-pointer-keyboard', keyboard, pointer, disposed: true });
  receipt.tests.push({ name: 'focus-safe-120hz-live-readout', ...await b.evaluate(() => globalThis.acceptance.liveReadoutChecks()) });
  receipt.tests.push({ name: 'scope-bound-viewport-input', ...await b.evaluate(() => globalThis.acceptance.viewportInputChecks()) });
  receipt.tests.push({ name: 'awaited-browser-entry-restart', ...await b.evaluate(() => globalThis.acceptance.awaitedRestartChecks()) });
  receipt.tests.push({ name: 'dedicated-component-worker', ...await b.evaluate(() => globalThis.acceptance.componentChecks()) });
  const vectors = JSON.parse(await readFile(join(output,'semantic-vectors.json'),'utf8'));
  const vectorDigest = createHash('sha256').update(await readFile(join(output,'semantic-vectors.json'))).digest('hex');
  if (receipt.build.semanticVectors?.sha256 !== vectorDigest) throw Error('Semantic vector digest differs from build receipt');
  for (const vector of vectors.vectors) {
    const semantic = await b.evaluate(id => globalThis.acceptance.semanticStart(id), vector.id);
    await b.getByRole('button', { name: 'Replace document', exact: true }).waitFor();
    await b.evaluate(() => globalThis.acceptance.semanticBeforeActivate());
    const button = b.getByRole('button', { name: 'Replace document', exact: true });
    await button.waitFor();
    await b.evaluate(() => globalThis.acceptance.semanticBeforeActivate());
    await button.click();
    if (vector.id === 'allow') {
      await b.waitForFunction(source => document.querySelector('#semantic')?.textContent === source, vector.source);
      await b.screenshot({ path: join(output, 'semantic.png') });
    }
    const result = await b.evaluate(() => globalThis.acceptance.semanticFinish());
    receipt.tests.push({ name: 'semantic-document-vector', ...semantic, ...result });
  }
  receipt.tests.push({ name: 'semantic-pending-write-teardown-and-failed-startup', ...await b.evaluate(() => globalThis.acceptance.semanticTeardownChecks()) });
  receipt.semanticVectors = { path: 'conformance/semantic-document@0.1.0/vectors.json', sha256: vectorDigest };
  const conformance = await b.evaluate(() => globalThis.acceptance.engineConformance());
  receipt.tests.push({ name: 'test-only-actual-engine-borrow-own-and-canonical-budgets', ...conformance });
  receipt.fullComponentConformance = !!conformance.retainedBorrow.rejectedBeforeHostRead && !!conformance.ownedDrop.passed && !!conformance.canonicalBudget.predecodeEnforced;
  receipt.cleanupB = await b.evaluate(() => globalThis.acceptance.stop());
  if (logs.some(line => line.startsWith('error:'))) throw Error('Unexpected console errors: '+logs.join('; '));
  if (errors.length) throw Error('Page errors: '+errors.join('; '));
  receipt.runtimeAcceptancePassed = true; // fullComponentConformance is a separate, stricter gate above.
} catch (error) { receipt.failure = { message: String(error), stack: error.stack }; process.exitCode = 1; }
finally { await context.close(); receipt.cleanup = { chromeContextClosed: true }; await writeFile(join(output, 'receipt.json'), JSON.stringify(receipt, null, 2)); console.log(JSON.stringify(receipt, null, 2)); }
