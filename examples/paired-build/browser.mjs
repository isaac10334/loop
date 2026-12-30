// Opt-in. Use Node with playwright-core and Chrome, plus Bun and the reviewed desktop compiler.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const browser = await chromium.launch({ channel: 'chrome', args: [
  '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
] });
const dir = await mkdtemp(join(tmpdir(), 'loop-build-'));
const binary = process.argv[2];
const children = [];
function start(file, ...args) {
  const child = spawn('bun', ['examples/paired-build/' + file + '.ts', ...args.map(String)], {
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  children.push(child);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return async command => {
    if (command) child.stdin.write(command + '\n');
    const result = await lines.next();
    if (result.done) throw Error(file + ' stopped');
    return JSON.parse(result.value);
  };
}
const timeout = setTimeout(() => {
  for (const child of children) child.kill();
  void browser.close();
}, 45000);

try {
  const db = join(dir, 'desktop.db');
  const owner = binary ? start('node', 'loopback', binary, db) : start('owner', db);
  const port = binary ? null : (await owner()).port;
  const desk = () => binary ? start('laptop', 'loopback', 'browser', binary)() : start('desk', port)();
  const { url } = await desk();
  const { url: off } = await start('desk', 'off')();
  const origin = new URL(url).origin;
  for (const headers of [{}, { origin: 'https://invalid.example' }, { origin, cookie: 'test=deny' }]) {
    assert.equal((await fetch(url + 'rpc', { method: 'POST', headers, body: 'invalid' })).status, 403);
  }

  const pins = new Set();
  const traffic = [];
  async function pair(address) {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(binary ? 10000 : 6000);
    await page.route('**/*', route => {
      const request = route.request();
      assert.equal(new URL(request.url()).origin, new URL(address).origin);
      if (request.method() === 'POST') {
        assert.equal(request.url(), address + 'rpc');
        traffic.push(request.postDataBuffer());
      }
      return route.continue();
    });
    await page.goto(address);
    await page.waitForFunction(() => document.querySelector('#peer').value);
    const pin = await page.inputValue('#peer');
    assert(!pins.has(pin));
    pins.add(pin);
    const desktop = binary && address === off ? { pin: Buffer.alloc(32, 1).toString('base64') } : await owner('relay ' + pin);
    await page.fill('#owner', desktop.pin);
    return page;
  }
  const disabled = await pair(off);
  assert.equal(traffic.length, 0);
  await disabled.click('#submit');
  await disabled.locator('output').filter({ hasText: 'Denied' }).waitFor();
  assert.equal(traffic.length, 1);
  assert(!traffic[0].includes('i32.const'));
  await disabled.close();

  const first = await pair(url);
  assert.equal(traffic.length, 1);
  await first.click('#submit');
  await first.locator('output').filter({ hasText: 'Submitted' }).waitFor();
  const id = await first.inputValue('#run');
  assert(id);
  const submitted = await first.textContent('#traffic');
  await first.close();

  const recovered = await pair(binary ? (await desk()).url : url);
  await recovered.fill('#run', id);
  assert(await recovered.isDisabled('#submit'));
  let receipt;
  for (let attempt = 0; attempt < 10; attempt++) {
    await recovered.click('#inspect');
    await recovered.locator('output').filter({ hasText: '"status"' }).waitFor();
    receipt = JSON.parse(await recovered.textContent('output'));
    if (receipt.status === 'succeeded') break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(receipt.status, 'succeeded');
  assert.equal(receipt.usage, 1);
  assert.equal(receipt.answer, 42);
  assert.equal(receipt.bytes, 39);
  assert.equal(receipt.digest, 'ccf59f0f7a7625ee380ed228905aadfa11072ac14cea1c53d1e7f3953d4d48c6');
  assert.equal(traffic.filter(body => body.includes('i32.const')).length, 1);
  const inspected = await recovered.textContent('#traffic');
  assert.equal((await owner('revoke')).revoked, true);
  await recovered.click('#inspect');
  await recovered.locator('output').filter({ hasText: 'Denied' }).waitFor();
  console.log({ chrome: browser.version(), route: binary ? 'browser over iroh loopback' : 'relay', freshPins: pins.size, submitted, inspected, ...receipt });
} finally {
  clearTimeout(timeout);
  await browser.close();
  await Promise.all(children.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const stopped = once(child, 'exit');
    child.kill();
    await stopped;
  }));
  await rm(dir, { recursive: true });
}
