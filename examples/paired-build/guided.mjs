// Opt-in Windows or Unix loopback check. No live modes, real journals or external browser requests.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { link, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const binary = resolve(process.argv[2]);
const kit = process.argv[3] && resolve(process.argv[3]);
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const browser = await chromium.launch({ channel: 'chrome', args: [
  '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
] });
const dir = await mkdtemp(join(tmpdir(), 'paired-guide-'));
const children = [];
async function start(owner, suffix = '') {
  const portable = !owner && kit;
  const args = [owner ? 'examples/paired-build/guided-owner.ts' : 'examples/paired-build/guided.ts',
    'test-loopback', binary];
  if (owner) args.push(join(dir, 'relay' + suffix + '.db'), join(dir, 'direct' + suffix + '.db'));
  const child = spawn(portable ? join(kit, 'bun.exe') : 'bun', portable ? ['guided.mjs', 'test-loopback'] : args, {
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, cwd: portable || process.cwd(),
  });
  children.push(child);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const { value } = await lines.next();
  assert(value && new URL(value).hostname === '127.0.0.1');
  return value;
}
const errors = [];
async function checkReceipt(page, expected, name) {
  // Never use the system clipboard or capture the surrounding private page.
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { async writeText(value) { window.copied = value; } },
  }));
  assert.equal(await page.textContent('#summary'), expected);
  if (process.env.LOOP_GUIDE_EVIDENCE) {
    const image = await page.locator('#recovery').screenshot();
    await writeFile(join(process.env.LOOP_GUIDE_EVIDENCE, name + '.png'), image, { flag: 'wx' });
  }
  await page.click('#copyReceipt');
  assert.equal(await page.evaluate(() => window.copied), expected);
}
async function open(url) {
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1024, height: 760 } });
  page.setDefaultTimeout(14000);
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(url).origin
    ? route.continue() : route.abort());
  await page.goto(url);
  await page.waitForSelector('#choose');
  return page;
}
const limit = setTimeout(() => { for (const child of children) child.kill(); void browser.close(); }, 90000);
try {
  const journal = join(dir, 'original.db');
  const alias = join(dir, 'alias.db');
  await writeFile(journal, '');
  await link(journal, alias);
  const denied = spawnSync('bun', ['examples/paired-build/guided-owner.ts', 'test-loopback', binary, journal, alias],
    { timeout: 5000, windowsHide: true, encoding: 'utf8' });
  assert.match(denied.stderr, /same journal/);
  const owner = await start(true);
  let laptop = await start(false);
  const origin = new URL(owner).origin;
  for (const headers of [{ origin }, { origin: 'https://invalid.example', 'X-Local-Control': new URL(owner).hash.slice(1) }]) {
    assert.equal((await fetch(origin + '/control', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'stop', fields: {} }),
    })).status, 403);
  }
  let desktop = await open(owner);
  let client = await open(laptop);
  async function pair(route) {
    await client.click('#' + route);
    await client.click('#start');
    await client.waitForSelector('#code');
    const code = await client.inputValue('#code');
    await desktop.click('#' + route);
    await desktop.fill('#remote', code);
    await desktop.click('#pair');
    await desktop.waitForSelector('#code');
    await client.fill('#remote', await desktop.inputValue('#code'));
    return code;
  }
  async function check() {
    await client.waitForSelector('#answer');
    assert.equal(await client.textContent('#answer'), '42');
    assert(await client.locator('#answer').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
    assert.match(await client.textContent('#proof'), /39 bytes verified · 1 accepted build/);
    await client.waitForFunction(() => document.querySelector('#path').textContent.includes('Direct IP'));
    assert.match(await client.textContent('#path'), /Loopback/);
    return client.inputValue('#id');
  }
  await desktop.fill('#remote', 'truncated');
  await desktop.click('#pair');
  await desktop.waitForSelector('#error');
  assert.match(await desktop.textContent('#error'), /full code/);
  // Delay a real local response so that the user can cancel mid-startup.
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const delayed = async request => {
    if (request.request().postDataJSON().action !== 'start') return request.fallback();
    const response = await request.fetch();
    started.resolve();
    await release.promise;
    await request.fulfill({ response });
  };
  await client.route('**/control', delayed);
  await client.click('#start');
  await started.promise;
  assert.match(await client.textContent('#status'), /35 seconds/);
  await client.click('#cancel');
  await client.waitForFunction(() => document.querySelector('#step').textContent.includes('cancelled'));
  release.resolve();
  await client.unroute('**/control', delayed);
  const code = await pair('relay');
  await client.click('#build');
  const id = await check();
  assert(id);
  await desktop.waitForFunction(() => document.querySelector('#outcome').textContent === 'Build accepted');
  await checkReceipt(desktop, 'Loopback · Browser relay mode\nBuild accepted\nAttempts 1 of 3\nAccepted builds 1 · No build fee', 'accepted');
  await client.close();
  await desktop.click('#reset');
  client = await open(laptop);
  assert.notEqual(await pair('relay'), code);
  assert.equal(await client.inputValue('#id'), id);
  assert(await client.isHidden('#build'));
  await client.click('#inspect');
  assert.equal(await check(), id);
  await desktop.click('#revoke');
  await desktop.waitForFunction(() => document.querySelector('#step').textContent.includes('Access revoked'));
  await client.click('#inspect');
  await client.waitForSelector('#error');
  assert(await client.isHidden('#answer'));
  assert(await client.isHidden('#recovery'));
  // A new laptop process has no in-memory ID. Recover from the owner's
  // existing journal with an explicitly supplied ID and no new submission.
  await client.click('#stop');
  await client.close();
  laptop = await start(false);
  client = await open(laptop);
  await pair('relay');
  await client.fill('#id', id);
  assert(await client.isHidden('#build'));
  await client.click('#inspect');
  assert.equal(await check(), id);
  await client.click('#reset');
  await desktop.click('#reset');
  await pair('direct');
  const directCode = await client.inputValue('#remote');
  await client.fill('#id', 'invalid-id');
  await client.click('#inspect');
  await client.waitForSelector('#error');
  assert.match(await client.textContent('#error'), /full run ID/);
  await client.fill('#id', '');
  await client.fill('#remote', 'wrong-recipient');
  await client.click('#build');
  await client.waitForFunction(() => document.querySelector('#error').textContent.includes('full code'));
  assert(await desktop.isHidden('#saved'));
  await client.fill('#remote', directCode);
  // Lose the local reply after the desktop accepted the build.
  const loseReply = async request => {
    if (request.request().postDataJSON().action !== 'build') return request.fallback();
    assert((await request.fetch()).ok());
    await request.abort();
  };
  await client.route('**/control', loseReply);
  await client.click('#build');
  await client.waitForSelector('#error');
  assert(await client.isHidden('#build'));
  await client.unroute('**/control', loseReply);
  await client.click('#reset');
  await desktop.click('#reset');
  await pair('direct');
  assert(await client.isHidden('#build'));
  await client.click('#inspect');
  const directId = await check();
  assert(directId && directId !== id);
  await desktop.click('#stop');
  await client.click('#reset');
  // Leave a committed claim with no worker, already outside the run window.
  const seed = spawnSync('bun', ['--no-env-file', '-e', `
    import { Builder } from './examples/paired-build/worker';
    import { Runs } from './examples/run-recovery/runs';
    const path = process.argv.at(-1);
    const builder = new Builder(path, () => 0);
    const id = builder.submit();
    builder.close();
    const runs = new Runs(path, () => 0);
    runs.claim(id, 'desktop');
    runs.close();
  `, join(dir, 'relay-new.db')], { timeout: 5000, windowsHide: true });
  assert.equal(seed.status, 0);
  desktop = await open(await start(true, '-new'));
  await desktop.waitForSelector('#recovery');
  await checkReceipt(desktop, 'Loopback · Browser relay mode\nRun deadline reached\nAttempts 1 of 3\nAccepted builds 0 · No build fee', 'deadline');
  await pair('relay');
  await client.fill('#id', await desktop.inputValue('#id'));
  await client.click('#inspect');
  await client.waitForFunction(() => document.querySelector('#outcome').textContent === 'No final result reported');
  assert(await client.isHidden('#build'));
  await client.click('#reset');
  await desktop.click('#reset');
  await pair('direct');
  assert.equal(await client.inputValue('#id'), '');
  assert(await client.isHidden('#save'));
  assert(await client.isEnabled('#build'));
  assert(await desktop.isHidden('#recovery'));
  for (const p of [client, desktop]) await p.click('#stop');
  for (const child of children) {
    if (child.exitCode === null) await once(child, 'exit');
    assert.equal(child.exitCode, 0);
  }
  assert.deepEqual(errors, []);
  console.log('Verified 42 from both routes on loopback, fresh codes, lost tab, recovery, revoke, restore and shutdown.');
} finally {
  clearTimeout(limit);
  await browser.close();
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
  await rm(dir, { recursive: true });
}
