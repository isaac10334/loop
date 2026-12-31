// Node Playwright wrapper for the receipt-pinned foreground Component proof.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [origin, temporary, step] = process.argv.slice(2);
if (!origin || !temporary || new URL(origin).hostname !== '127.0.0.1') throw Error('Expected a loopback origin and temporary directory');
const { PLAYWRIGHT_MODULE } = process.env;
const { chromium } = await import(PLAYWRIGHT_MODULE ? pathToFileURL(PLAYWRIGHT_MODULE).href : 'playwright');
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
  if (process.env.LOOP_FOREGROUND_CAPTURE) {
    const stage = ['Build A', 'Build B', 'Failed edit · B retained', 'Restore A'][Number(step)];
    if (!stage) throw Error('Unknown proof step');
    await page.setViewportSize({ width: 840, height: 310 });
    await page.evaluate(({ stage, result }) => {
      document.body.style.cssText = 'font:18px system-ui;color:#182e43;margin:32px;background:#f3f8fb';
      const heading = document.createElement('h1'), details = document.createElement('pre');
      heading.textContent = stage;
      details.style.fontSize = '16px';
      details.textContent = [
        'invoke-v1 returned  ' + result.result,
        result.digest,
        'Digest mismatch rejected  ' + result.mismatchRejected,
        'Unknown export rejected   ' + result.unallowlistedRejected,
        'Workers after disposal    ' + result.cleanup.workers,
      ].join('\n');
      document.body.append('Loop  /  Chrome worker  /  Foreground Component', heading, details);
    }, { stage, result });
    await page.screenshot({ path: join(process.env.LOOP_FOREGROUND_CAPTURE, 'foreground-' + Number(step) + '.png') });
  }
  console.log(JSON.stringify({ browser: context.browser()?.version(), ...result }));
} finally { await context.close(); }
