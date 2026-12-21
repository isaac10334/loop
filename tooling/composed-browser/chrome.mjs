/** Isolated existing Chrome; compare all bytes outside the page. */
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [url, reference, response, mode] = process.argv.slice(2);
const { origin, hostname, protocol } = new URL(url);
if (hostname !== '127.0.0.1' || protocol !== 'http:') throw Error('Expected loopback URL');
const { PLAYWRIGHT_MODULE, CHROME_EXECUTABLE } = process.env;
const { chromium } = await import(PLAYWRIGHT_MODULE ? pathToFileURL(resolve(PLAYWRIGHT_MODULE)).href : 'playwright');
const browser = await chromium.launch(CHROME_EXECUTABLE ? { executablePath: CHROME_EXECUTABLE } : { channel: 'chrome' });
try {
  const page = await browser.newPage();
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  page.on('pageerror', error => console.error(error));
  page.on('console', message => { if (message.type() === 'error') console.error(message.text()); });
  await page.goto(url);
  await page.waitForFunction(() => globalThis.receipt !== undefined, null, { timeout: 60_000 });
  const { error, result } = await page.evaluate(() => globalThis.receipt);
  if (error) throw Error(error);
  const { pixels, ...receipt } = result;
  const actual = Buffer.from(pixels, 'base64');
  if (response && result.response !== response) throw Error(`Response ${result.response}, expected ${response}`);
  if (actual.length !== result.width * result.height * 4) throw Error(`Invalid RGBA length ${actual.length}`);
  if (mode === 'capture') {
    await writeFile(reference, actual, { flag: 'wx' });
    receipt.capturedBytes = actual.length;
  } else {
    const expected = await readFile(reference);
    if (actual.length !== expected.length) throw Error(`Invalid RGBA length ${actual.length}, expected ${expected.length}`);
    const i = actual.findIndex((byte, i) => byte !== expected[i]);
    if (i !== -1) throw Error(`RGBA mismatch at byte ${i}: read ${actual[i]}, expected ${expected[i]}`);
    receipt.matchedBytes = actual.length;
  }
  console.log(JSON.stringify({ browser: browser.version(), ...receipt,
    rgbaSha256: createHash('sha256').update(actual).digest('hex') }, null, 2));
} finally { await browser.close(); }
