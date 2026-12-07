// Use an existing Playwright install and an isolated Chrome session.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [origin] = process.argv.slice(2);
if (!origin || new URL(origin).hostname !== '127.0.0.1') throw Error('Expected a loopback origin');
const { PLAYWRIGHT_MODULE, CHROME_EXECUTABLE } = process.env;
const { chromium } = await import(PLAYWRIGHT_MODULE ? pathToFileURL(resolve(PLAYWRIGHT_MODULE)).href : 'playwright');
const browser = await chromium.launch(CHROME_EXECUTABLE ? { executablePath: CHROME_EXECUTABLE } : { channel: 'chrome' });
try {
  const page = await browser.newPage(), errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(origin);
  await page.waitForFunction(() => globalThis.gpuSmokeReceipt !== undefined, null, { timeout: 20_000 });
  const { result, error } = await page.evaluate(() => globalThis.gpuSmokeReceipt);
  if (error || errors.length) throw Error([error, ...errors].filter(Boolean).join('; '));
  console.log(JSON.stringify({ browser: browser.version(), ...result }, null, 2));
} finally {
  await browser.close();
}
