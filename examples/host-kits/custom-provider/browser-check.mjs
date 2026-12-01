// Headless CLI/browser acceptance. Requires an explicitly installed Playwright module.
// node browser-check.mjs <loop executable> <prepared consumer> <new receipt directory>
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, readdir, cp } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [cliArg, rootArg, outputArg] = process.argv.slice(2);
if (!cliArg || !rootArg || !outputArg || !process.env.PLAYWRIGHT_MODULE) throw Error('Pass CLI, prepared consumer, new receipt directory and PLAYWRIGHT_MODULE');
const cli = resolve(cliArg), root = resolve(rootArg), output = resolve(outputArg);
await mkdir(output); // Refuse an existing receipt directory; preserve previous artifacts.
const { chromium } = await import(pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href);
const receipt = { cliSha256: createHash('sha256').update(await readFile(cli)).digest('hex'), root, tests: [], errors: [] };
const selectors = config => ['--config', config, '--target', 'counter', '--trust-local-config', '--json'];
const args = selectors('official.config.ts');
const invoke = async argv => {
  const child = spawn(cli, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
  const code = await new Promise((res, rej) => { child.on('exit', res); child.on('error', rej); });
  return { code, stdout, stderr };
};
const run = async argv => {
  const { code, stdout, stderr } = await invoke(argv);
  if (code !== 0) throw Error(`CLI exit ${code}: ${stderr}\n${stdout}`);
  return JSON.parse(stdout);
};
let context, launch, server;
let instance = `counter-check-${Date.now().toString(36)}`;
async function waitForLaunch(instance, process, getErrors) {
  const until = Date.now() + 30000;
  while (Date.now() < until) {
    try { for (const epoch of await readdir(join(root, '.loop/instances/counter', instance))) {
      const path = join(root, '.loop/instances/counter', instance, epoch, 'launch.json');
      const candidate = JSON.parse(await readFile(path, 'utf8'));
      if (['awaiting-browser', 'active'].includes(candidate.state)) return { ...candidate, path };
    } } catch {}
    if (process.exitCode !== null || process.signalCode !== null) throw Error(`Launch exited: ${getErrors()}`);
    await new Promise(r => setTimeout(r, 50));
  }
  throw Error('No endpoint before deadline');
}
try {
  receipt.inspect = await run(['inspect', root, '--json']);
  receipt.evaluation = await run(['inspect', root, '--evaluate-config', ...args]);
  receipt.build = await run(['build', root, ...args]);
  const relocated = join(output, 'static'); await cp(join(root, 'dist/counter'), relocated, { recursive: true });
  server = createServer(async (req, res) => {
    const name = new URL(req.url, 'http://localhost').pathname === '/' ? 'index.html' : req.url.slice(1);
    if (!['index.html', 'app.js'].includes(name)) { res.writeHead(404); res.end(); return; }
    try { res.setHeader('content-type', name.endsWith('.js') ? 'application/javascript' : 'text/html'); res.end(await readFile(join(relocated, name))); }
    catch { res.writeHead(404); res.end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  context = await chromium.launchPersistentContext(join(output, 'profile'), { headless: true, ...(process.env.CHROME_EXECUTABLE ? { executablePath: process.env.CHROME_EXECUTABLE } : {}), args: ['--no-first-run', '--disable-background-networking'] });
  receipt.browser = context.browser()?.version();
  async function pageAt(url) {
    const page = await context.newPage();
    page.on('pageerror', error => receipt.errors.push(String(error)));
    page.on('console', message => { if (message.type() === 'error') receipt.errors.push(message.text()); });
    await page.goto(url); await page.getByRole('button', { name: 'Increment counter', exact: true }).waitFor(); return page;
  }
  async function count(page, value) { await page.waitForFunction(value => document.querySelector('[data-loop-key="count"]')?.textContent === `Count: ${value}`, value); }
  const staticPage = await pageAt(`http://127.0.0.1:${server.address().port}`);
  await staticPage.getByRole('button', { name: 'Increment counter', exact: true }).click(); await count(staticPage, 1);
  receipt.tests.push('relocated static build uses installed public packages'); await staticPage.close();
  let launchError = '';
  launch = spawn(cli, ['dev', root, ...args, '--instance', instance], { stdio: ['ignore', 'pipe', 'pipe'] });
  launch.stdout.on('data', () => {}); launch.stderr.on('data', b => launchError += b);
  const completion = new Promise((res, rej) => { launch.on('exit', res); launch.on('error', rej); });
  const record = await waitForLaunch(instance, launch, () => launchError);
  receipt.endpoint = record.endpoint;
  const page = await pageAt(record.endpoint), button = () => page.getByRole('button', { name: 'Increment counter', exact: true });
  await count(page, 0); await button().click(); await count(page, 1);
  const input = page.getByRole('textbox', { name: 'Increment amount (1 to 100)', exact: true });
  await input.fill('5'); await input.press('Tab');
  await page.waitForFunction(() => document.querySelector('[data-loop-key="step"]')?.value === '5');
  await button().focus(); await page.keyboard.press('Enter'); await count(page, 6);
  await page.keyboard.press('Space'); await count(page, 11);
  await input.fill('0'); await input.press('Tab');
  await page.waitForFunction(() => document.querySelector('[data-loop-key="increment"]')?.disabled === true);
  await count(page, 11);
  await input.fill('2'); await input.press('Tab');
  await page.waitForFunction(() => document.querySelector('[data-loop-key="increment"]')?.disabled === false);
  await button().click(); await count(page, 13);
  receipt.tests.push('pointer + Enter + Space invoke provider; input 5 changes step; 0 denied; 2 recovers');
  await page.screenshot({ path: join(output, 'counter.png') });
  await page.evaluate(() => { globalThis.oldCounterButton = document.querySelector('[data-loop-key="increment"]'); });
  receipt.stop = await run(['stop', instance, '--root', root, '--json']);
  if (await completion !== 0) throw Error(`Launch did not exit cleanly: ${launchError}`);
  if (await page.locator('#app').textContent() !== '') throw Error('DOM not emptied before stop');
  await page.evaluate(() => globalThis.oldCounterButton.click());
  if (await page.locator('#app').textContent() !== '') throw Error('Detached button changed disposed surface');
  receipt.tests.push('stop joins event task, empties DOM; detached button inert');
  await page.close();

  const custom = selectors('loop.config.ts');
  const evaluated = await run(['inspect', root, '--evaluate-config', ...custom]);
  const plan = evaluated.result;
  if (!evaluated.executedConfig || plan.kit.id !== 'example:kit/counter-browser'
      || plan.coordinator.export !== 'startCounterBrowser' || !/^[a-f0-9]{64}$/.test(plan.coordinator.sha256)
      || !plan.plugins.some(p => p.identity.id === 'example:plugin/counter' && p.hooks.join(',') === 'prepare,ready,quiesce')) {
    throw Error('Custom plan did not pin the coordinator and provider hooks');
  }
  const unsupported = await invoke(['build', root, ...custom]);
  if (unsupported.code === 0 || !JSON.parse(unsupported.stdout).diagnostics.some(d => d.code === 'E_NONPORTABLE_CALLBACK')) {
    throw Error('Static build did not reject live config callbacks');
  }
  receipt.tests.push('custom plan pins coordinator and provider hooks; static callback build refused');

  instance += '-custom';
  let customStderr = '';
  launch = spawn(cli, ['dev', root, ...custom, '--instance', instance], { stdio: ['ignore', 'pipe', 'pipe'] });
  launch.stdout.resume(); launch.stderr.on('data', b => customStderr += b);
  const customCompletion = new Promise((res, rej) => { launch.on('close', res); launch.on('error', rej); });
  const customRecord = await waitForLaunch(instance, launch, () => customStderr);
  if (customRecord.planId !== plan.planId) throw Error('Custom dev plan differs from inspected plan');
  const customPage = await pageAt(customRecord.endpoint);
  await customPage.waitForFunction(() => document.documentElement.dataset.counterCoordinator === 'example:kit/counter-browser');
  await count(customPage, 0);
  await customPage.getByRole('button', { name: 'Increment counter', exact: true }).click();
  await count(customPage, 1);
  await run(['stop', instance, '--root', root, '--json']);
  if (await customCompletion !== 0) throw Error(`Custom launch did not exit cleanly: ${customStderr}`);
  const stopped = JSON.parse(await readFile(customRecord.path, 'utf8'));
  if (stopped.state !== 'stopped' || await customPage.locator('#app').textContent() !== ''
      || await customPage.locator('html').getAttribute('data-counter-coordinator') !== null) {
    throw Error('Custom runtime did not dispose before stop');
  }
  const hooks = ['prepare', 'ready', 'quiesce'].map(phase => `custom-provider:${phase} target=counter instance=${instance} epoch=${customRecord.epoch}`);
  const positions = hooks.map(message => customStderr.indexOf(message));
  if (positions[0] < 0 || positions[1] <= positions[0] || positions[2] <= positions[1]
      || hooks.some((message, i) => customStderr.lastIndexOf(message) !== positions[i])) {
    throw Error(`Custom lifecycle hooks not observed once in order: ${customStderr}`);
  }
  receipt.custom = { planId: plan.planId, coordinator: plan.coordinator, epoch: customRecord.epoch, hooks, state: stopped.state };
  receipt.tests.push('real custom coordinator and provider execute in Chrome; prepare/ready/quiesce run once and stop joins');
  if (receipt.errors.length) throw Error('Browser reported errors');
  receipt.passed = true;
} catch (error) { receipt.failure = String(error); process.exitCode = 1; }
finally {
  if (launch?.exitCode === null) { try { await run(['stop', instance, '--root', root, '--json']); } catch { launch.kill(); } }
  if (context) await context.close(); if (server) await new Promise(r => server.close(r));
  await writeFile(join(output, 'receipt.json'), JSON.stringify(receipt, null, 2));
  console.log(JSON.stringify({ passed: receipt.passed ?? false, output, tests: receipt.tests, failure: receipt.failure }, null, 2));
}
