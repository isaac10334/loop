// Headless Chrome driver for LK-58, LK-59, and LK-60 browser seams smoke.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [origin] = process.argv.slice(2);
if (!origin || new URL(origin).hostname !== '127.0.0.1') throw Error('Expected a loopback origin');
const modulePath = process.env.PLAYWRIGHT_MODULE ?? 'C:/Users/ijhar/Desktop/deepseek-harness/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/index.mjs';
const { chromium } = await import(pathToFileURL(resolve(modulePath)).href);
const browser = await chromium.launch({
  executablePath: process.env.CHROME_EXECUTABLE ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: process.env.LOOP_HEADED !== '1',
});
try {
  const page = await browser.newPage(), errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(origin);
  await page.waitForFunction(() => globalThis.seamsSmokeReceipt !== undefined, null, { timeout: 20_000 });
  const { result, error } = await page.evaluate(() => globalThis.seamsSmokeReceipt);
  if (error || errors.length) throw Error([error, ...errors].filter(Boolean).join('; '));
  console.log(JSON.stringify({ browser: browser.version(), ...result }, null, 2));
} finally {
  await browser.close();
}
