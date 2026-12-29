// Playwright fulfills these requests locally. No server, external URLs or real profile.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const { PLAYWRIGHT_MODULE, CHROME_EXECUTABLE } = process.env;
const { chromium } = await import(PLAYWRIGHT_MODULE ? pathToFileURL(PLAYWRIGHT_MODULE).href : 'playwright');
const browser = await chromium.launch(CHROME_EXECUTABLE ? { executablePath: CHROME_EXECUTABLE } : { channel: 'chrome' });
const origin = 'http://127.0.0.1:49152';
try {
  const page = await browser.newPage({ serviceWorkers: 'block', offline: true });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({
      contentType: 'text/html',
      body: '<script type="importmap">{"imports":{"workshop-palette":"./provider.mjs"}}</script>',
    });
    const name = url.pathname.slice(1);
    if (!/^(host\.mjs|provider\.mjs|guest\.js|guest\.core\d*\.wasm)$/.test(name)) return route.abort();
    const file = name === 'provider.mjs' ? 'node_modules/workshop-palette/palette.mjs' : name;
    await route.fulfill({ body: await readFile(file), contentType: name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript' });
  });
  await page.goto(origin);
  const response = await page.evaluate(async () => {
    if (navigator.onLine) throw Error('expected an offline browser');
    const { frame } = await import('./host.mjs');
    return frame(name => WebAssembly.compileStreaming(fetch(name)));
  });
  console.log(JSON.stringify({ browser: browser.version(), response }));
} finally {
  await browser.close();
}
