// Node Playwright wrapper for the receipt-pinned foreground Component proof.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [origin, temporary] = process.argv.slice(2);
if (!origin || !temporary || new URL(origin).hostname !== '127.0.0.1') throw Error('Expected a loopback origin and temporary directory');
const modulePath = process.env.PLAYWRIGHT_MODULE ?? 'C:/Users/ijhar/Desktop/deepseek-harness/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/index.mjs';
const { chromium } = await import(pathToFileURL(modulePath).href);
const temp = join(temporary, 'chrome-temp');
await mkdir(temp, { recursive: true });
process.env.TEMP = temp; process.env.TMP = temp;
const context = await chromium.launchPersistentContext(join(temporary, 'chrome-profile'), {
  executablePath: process.env.CHROME_EXECUTABLE ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: process.env.LOOP_HEADED !== '1', downloadsPath: temp,
  args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'],
});
try {
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(origin);
  await page.waitForFunction(() => typeof globalThis.foregroundByteProof === 'function');
  const result = await page.evaluate(() => globalThis.foregroundByteProof());
  if (errors.length) throw Error(`Browser errors: ${errors.join('; ')}`);
  console.log(JSON.stringify({ browser: context.browser()?.version(), ...result }));
} finally { await context.close(); }
