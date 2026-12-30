// Use an existing Playwright install and an isolated Chrome session.
import { resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
const selective = process.argv[3] === '--selective';
const replay = process.argv[3] === '--replay';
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
  await page.waitForFunction(() => globalThis.gpuSmokeReceipt !== undefined, null, { timeout: replay ? 90_000 : 20_000 });
  const { result, error, captures } = await page.evaluate(() => globalThis.gpuSmokeReceipt);
  if (error || errors.length) throw Error([error, ...errors].filter(Boolean).join('; '));
  const receipt = JSON.stringify({ browser: browser.version(), ...result }, null, 2);
  if (replay || selective) {
    const dir = 'target/browser-webgpu';
    await mkdir(dir, { recursive: true });
    if (replay) for (const name of ['before', 'after']) {
      await writeFile(`${dir}/${name}.png`, Buffer.from(captures[name].split(',')[1], 'base64'));
    }
    const name = selective ? 'selective' : 'receipt';
    await writeFile(`${dir}/${name}.json`, receipt + '\n');
  }
  console.log(receipt);
} finally {
  await browser.close();
}
