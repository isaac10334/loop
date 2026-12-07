// Headless Chrome driver for the browser Web Worker WIT-boundary oracle (`LK-51`).
import { writeFile, mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const [origin, output, seedStr, sequencesStr, stepsStr] = process.argv.slice(2);
const modulePath =
  process.env.PLAYWRIGHT_MODULE ??
  'C:/Users/ijhar/Desktop/deepseek-harness/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/index.mjs';
const { chromium } = await import(pathToFileURL(modulePath).href);
const temporary = join(output, 'chrome-temp');
await mkdir(temporary, { recursive: true });
process.env.TEMP = temporary;
process.env.TMP = temporary;

const context = await chromium.launchPersistentContext(join(output, 'chrome-profile'), {
  executablePath: process.env.CHROME_EXECUTABLE ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: process.env.LOOP_HEADED !== '1',
  downloadsPath: temporary,
  args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'],
});

const errors = [];
try {
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(origin);
  await page.waitForFunction(() => !!globalThis.witOracle);
  const receipt = await page.evaluate(
    params => globalThis.witOracle.run(params),
    {
      seed: Number(seedStr),
      sequences: Number(sequencesStr),
      stepsPerSequence: Number(stepsStr),
    },
  );
  if (errors.length > 0) {
    receipt.passed = false;
    receipt.failures.push({
      sequence: 0,
      step: 0,
      operation: 'browser-pageerror',
      law: 'trap-containment',
      expected: 'no page errors',
      actual: errors.join('; '),
    });
  }
  await writeFile(join(output, 'browser-oracle-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(JSON.stringify(receipt, null, 2));
  if (!receipt.passed) process.exitCode = 1;
} finally {
  await context.close();
}
