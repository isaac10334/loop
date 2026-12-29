/** Compare one local recipe preview in Node and offline Chrome. Neither host executes a build. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

if (process.argv.length !== 3) throw Error('Usage: node tooling/executor-routing-proof.mjs <routes.json>');
const { PLAYWRIGHT_MODULE, CHROME_EXECUTABLE } = process.env;
const { chromium } = await import(PLAYWRIGHT_MODULE ? pathToFileURL(PLAYWRIGHT_MODULE).href : 'playwright');
const input = await readFile(process.argv[2], 'utf8');
const code = await readFile(new URL('../packages/workspace/dist/executor-routing.js', import.meta.url));
const moduleUrl = 'data:text/javascript;base64,' + code.toString('base64');

// Pass identical module and task bytes to both engines. Only the second preview
// explicitly requests a simulated peer and includes it in both policy lists.
async function preview({ input, moduleUrl }) {
  if (typeof window !== 'undefined' && navigator.onLine) throw Error('Expected offline Chrome');
  const { routeExecutors } = await import(moduleUrl);
  const { request, requirements, policy, offers } = JSON.parse(input);
  const local = routeExecutors(request, requirements, policy, offers);
  const paired = routeExecutors(request, requirements, {
    ...policy, paired: 'paired', trusted: ['local', 'paired'], audiences: ['local', 'paired'],
  }, offers);
  return { local, paired };
}

const expected = await preview({ input, moduleUrl });
assert.deepEqual(expected.local.eligible, ['local']);
assert.deepEqual(expected.paired.eligible, ['local', 'paired']);
assert.deepEqual(expected.local.excluded.map(x => x.id).sort(), ['browser', 'paired']);
assert.deepEqual(expected.paired.excluded.map(x => x.id), ['browser']);
assert(expected.local.excluded.find(x => x.id === 'paired').reasons.includes('paired-not-requested'));
for (const result of [expected.local, expected.paired]) {
  assert(result.excluded.find(x => x.id === 'browser').reasons.includes('missing-compiler'));
}
const browser = await chromium.launch({
  ...(CHROME_EXECUTABLE ? { executablePath: CHROME_EXECUTABLE } : { channel: 'chrome' }),
  args: ['--disable-background-networking'],
});
try {
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block' });
  await page.route('**/*', route => route.abort());
  const actual = await page.evaluate(preview, { input, moduleUrl });
  assert.deepEqual(actual, expected);
  const sha256 = data => createHash('sha256').update(data).digest('hex');
  console.log(JSON.stringify({ node: process.version, chrome: browser.version(),
    moduleSha256: sha256(code), inputSha256: sha256(input), ...actual }, null, 2));
} finally {
  await browser.close();
}
