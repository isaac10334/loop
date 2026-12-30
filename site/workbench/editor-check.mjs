// Run with Node and an installed Playwright + Chrome against a local site build.
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve, sep, extname } from 'node:path';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
const vm = process.argv.includes('--vm');
const root = resolve('target/site');
const kit = vm ? resolve(process.argv[3]) : '';
let missing = true, changed = false;
const mime = { '.txt':'text/plain; charset=utf-8', '.html':'text/html', '.js':'text/javascript', '.mjs':'text/javascript', '.css':'text/css', '.wasm':'application/wasm' };
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname.replace(/^\/loop\//, '');
  const file = resolve(root, path.endsWith('/') ? path + 'index.html' : path);
  try {
    if (!file.startsWith(root + sep) || (missing && file.endsWith('preview.js'))) throw Error();
    const bytes = changed && file.endsWith('preview.js') ? Buffer.from('self.onmessage = () => {}') : await readFile(file);
    res.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream', 'Cache-Control':'no-store' });
    res.end(bytes);
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + server.address().port + '/loop/playground/?example=code#code';
const browser = await chromium.launch({ executablePath:process.env.CHROME_PATH });
try {
  const context = await browser.newContext({ viewport: { width:1440, height:900 } });
  const page = await context.newPage();
  page.on('pageerror', error => console.error(error.stack));
  async function capture(name) {
    if (process.env.EDITOR_EVIDENCE) await page.locator('.calculator').screenshot({
      path: resolve(process.env.EDITOR_EVIDENCE, name + '.png'),
    });
  }
  const status = page.locator('.calculator [data-status]');
  const source = page.locator('#desk-source');
  const tests = page.locator('#desk-tests');
  const language = page.locator('.calculator [data-language]');
  const install = page.locator('.calculator [data-install]');
  const run = page.locator('.calculator [data-run]');
  const wait = async (pattern, selector = '.calculator [data-status]') => {
    try { await page.locator(selector).filter({hasText:pattern}).waitFor({ timeout:vm ? 65000 : 9000 }); }
    catch (e) { console.error(await page.locator(selector).textContent()); throw e; }
  };
  const cdp = await browser.newBrowserCDPSession();
  async function memory() {
    if (process.platform !== 'win32') return;
    const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
    const ids = processInfo.filter(p => p.type === 'renderer').map(p => Number(p.id));
    if (!ids.length) return;
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | Select-Object Id,WorkingSet64,PeakWorkingSet64 | ConvertTo-Json -Compress`],
      {encoding:'utf8', windowsHide:true});
    console.log('Renderer working sets (bytes)', output.trim());
  }
  await page.goto(url);
  console.log('Initial page bytes', await page.evaluate(() =>
    performance.getEntries().reduce((total, entry) => total + (entry.encodedBodySize || 0), 0)));
  await install.click();
  await wait(/Could not cache/, '.calculator [data-cache]');
  missing = false;
  await install.click();
  await wait(/Offline tools ready/, '.calculator [data-cache]');
  const cached = await page.evaluate(async () => {
    const key = (await caches.keys()).find(name => name.startsWith('loop-editor/'));
    const cache = await caches.open(key);
    const entries = await cache.keys();
    let bytes = 0;
    for (const req of entries) bytes += (await (await cache.match(req)).arrayBuffer()).byteLength;
    const preview = entries.find(req => /\/[0-9a-f]{64}\/preview.js$/.test(req.url));
    if (!preview || !(await cache.delete(preview))) throw Error('Missing pinned preview worker.');
    return { files:entries.length, bytes };
  });
  console.log('Offline kit', cached);
  changed = true;
  await install.click();
  await wait(/Could not cache/, '.calculator [data-cache]');
  changed = false;
  await install.click();
  await wait(/Offline tools ready/, '.calculator [data-cache]');
  if (vm) {
    await page.locator('.kit-drawer summary').click();
    const picker = page.locator('[data-kit]');
    const damaged = await readFile(kit);
    damaged[0] ^= 1;
    await picker.setInputFiles({ name:'bad.kit', mimeType:'application/octet-stream', buffer:damaged });
    await wait(/does not match/, '[data-kit-status]');
    await picker.setInputFiles(kit);
    await wait(/Verified/, '[data-kit-status]');
    console.log('User kit bytes', damaged.length);
  }
  await context.setOffline(true);
  await page.reload();
  const notices = page.getByRole('link', {name:'Tool licenses and notices'});
  const body = await notices.evaluate(async link => (await fetch(link.href)).text());
  assert.equal(body, await readFile(resolve(root, 'playground/tool-notices.txt'), 'utf8'));
  for (const text of ['TypeScript 5.9.3','ThirdPartyNotices','LLVM Exceptions','UNICODE LICENSE V3','WASI runtime notices'])
    assert.ok(body.includes(text), 'Missing ' + text);
  const original = await source.inputValue();
  await page.locator('[data-clear]').last().click();
  assert.equal(await source.inputValue(), '');
  await source.fill('(module\n (oops))');
  await source.press('Control+Enter');
  await wait(/Line 2/);
  const edit = original.replace('const 2','const 3');
  await source.fill('(module (func (export "transform") (param i32) (result i32) (loop $spin (br $spin)) unreachable))');
  await run.click();
  await wait(/Time limit reached/);
  await source.fill(edit);
  await tests.fill('4 -> 13\n-3 -> -8');
  await page.evaluate(() => {
    document.querySelector('.calculator [data-run]').click();
    document.querySelector('.calculator [data-stop]').click();
  });
  await wait(/Cancelled/);
  async function check() {
    await run.click();
    await wait(/2\/2 passed/);
    console.log(await status.textContent());
    if (['wat','lua','dc'].includes(await language.inputValue())) {
      for (const worker of page.workers()) await worker.waitForEvent('close', {timeout:2000});
      assert.equal(page.workers().length, 0, 'single-use workers must terminate');
    }
    assert.match(await page.locator('.calculator [data-report]').textContent(), /4 → 13/);
  }
  async function replay(route) {
    const project = page.waitForEvent('download');
    await page.getByText('project.json',{exact:true}).click();
    const manifest = JSON.parse(await readFile(await (await project).path(), 'utf8'));
    assert.equal(manifest.files['main.wat'], edit);
    assert.equal(manifest.files['tests.txt'], await tests.inputValue());
    assert.match(manifest.files['world.wit'], /export transform: func\(value: s32\) -> s32/);
    assert.equal(manifest.route, route);
    assert.ok(Object.keys(manifest.pins).some(path => /^[0-9a-f]{64}\/assemble.js$/.test(path)));
    if (route === 'linux-i386') assert.ok(manifest.pins['loop-i386.kit']);
    for (const [name, pin] of Object.entries(manifest.pins)) {
      const bytes = await readFile(name === 'loop-i386.kit' ? kit : resolve(root, 'playground', name));
      assert.equal(createHash('sha256').update(bytes).digest('hex'), pin);
    }
    const download = page.waitForEvent('download');
    await page.getByText('calculator.wasm',{exact:true}).click();
    const file = await (await download).path();
    execFileSync('wasm-tools', ['validate', file]);
    for (const line of manifest.files['tests.txt'].split('\n')) {
      const [input, expected] = line.split(' -> ');
      const output = execFileSync('wasmtime', ['run','--invoke',`transform(${input})`,file],{encoding:'utf8'});
      assert.equal(output.trim(), expected);
    }
    console.log('Native Component replay', (await stat(file)).size, 'bytes');
  }
  await memory();
  await check();
  await replay('direct');
  await memory();
  await page.goto(url.replace('/?example', '/index.html?example'));
  assert.equal(await source.inputValue(), edit);
  assert.equal(await tests.inputValue(), '4 -> 13\n-3 -> -8');
  await check();
  if (vm) {
    await page.locator('[data-route] select').selectOption('vm');
    await check();
    await replay('linux-i386');
    await capture('desktop');
    await memory();
    await check();
  }
  await page.setViewportSize({width:390,height:844});
  for (const lang of vm ? ['js','ts','lua','dc'] : ['js','ts']) {
    await language.selectOption(lang);
    await source.fill(lang === 'dc' ? '3 * 1 +' : (await source.inputValue()).replace('* 2', '* 3'));
    await check();
    await check();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (lang !== 'dc') {
      await page.locator('[data-extra]').click();
      await tests.fill({js:'-1 -> 0\n8 -> 5', ts:'61 -> 1\n95 -> 3', lua:'-4 -> 10\n20 -> 55'}[lang]);
      await run.click();
      await wait(/2\/2 passed/);
      if (lang === 'lua') {
        await capture('mobile');
        const lua = await source.inputValue();
        await page.reload();
        await page.waitForFunction(() => document.querySelector('.calculator [data-language]').value === 'lua');
        assert.equal(await source.inputValue(), lua);
      }
      await tests.fill('4 -> 13\n-3 -> -8');
    }
  }
  if (vm) {
    await source.fill('r');
    await run.click();
    await wait(/Use unsigned integers/);
    await page.locator('.kit-drawer summary').click();
    await page.locator('[data-remove-kit]').click();
    await wait(/No kit installed/, '[data-kit-status]');
    await page.reload();
    await page.locator('.kit-drawer summary').click();
    await wait(/No kit installed/, '[data-kit-status]');
    assert.equal(await language.locator('option[value=lua]').count(),0);
    await memory();
  }
  await language.selectOption('js');
  await source.fill('function transform(x) { return fetch(x); }');
  await run.click();
  await wait(/Line 1/);
  await page.locator('[data-example-code]').click();
  await page.locator('[data-undo]').last().click();
  assert.match(await source.inputValue(), /fetch/);
  console.log(browser.version(), 'offline reopen, keyboard, denial, undo and mobile layout passed');
} finally {
  await browser.close();
  server.close();
}
