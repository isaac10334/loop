// Offline, no bundle or server. Use the installed public package and the checkout's roll sources.
import { mkdirSync, readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { pathToFileURL } from 'node:url';

export async function launch(out) {
  if (!out) throw Error('Pass a disposable evidence directory');
  mkdirSync(out, { recursive: true });
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
  return chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true });
}

export async function rollPage(browser, deviceScaleFactor) {
  const page = await browser.newPage({ viewport: { width: 1216, height: 880 }, deviceScaleFactor, offline: true });
  const origin = 'https://roll.test/';
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const ui = import.meta.resolve('@loop-kit/ui');
  await page.route('**/*', route => {
    const url = route.request().url();
    if (!url.startsWith(origin)) return route.abort();
    const path = url.slice(origin.length);
    if (!path) return route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta charset=utf-8><title>Shared roll</title>
      <script type="importmap">{"imports":{"@loop-kit/ui":"/ui/index.js"}}</script><main></main>` });
    if (/^ui\/[\w/-]+\.js$/.test(path)) return route.fulfill({ contentType: 'text/javascript',
      body: readFileSync(new URL(path.slice(3), ui)) });
    if (path === 'roll/roll.css') return route.fulfill({ contentType: 'text/javascript',
      body: `const style = document.createElement('style'); style.textContent = ${JSON.stringify(readFileSync(new URL('./roll.css', import.meta.url), 'utf8'))}; document.head.append(style);` });
    if (!/^(roll\/[\w-]+|document|journal)\.js$/.test(path)) return route.abort();
    const source = readFileSync(new URL('../' + path.replace(/\.js$/, '.ts'), import.meta.url), 'utf8');
    return route.fulfill({ contentType: 'text/javascript', body: stripTypeScriptTypes(source) });
  });
  return { page, errors, origin };
}
