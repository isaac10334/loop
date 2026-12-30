import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { serve } from './server.mjs';
import { seed } from './writer.mjs';

const { PLAYWRIGHT_MODULE, CHROME_EXECUTABLE } = process.env;
const { chromium } = await import(PLAYWRIGHT_MODULE ? pathToFileURL(resolve(PLAYWRIGHT_MODULE)).href : 'playwright');
const binary = resolve(process.argv[2]);
const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'loop-share-'));
const original = join(root, 'original');
const store = join(original, 'writer.db');
const responseBytes = { alice: 0, bob: 0 };
const onResponse = (user, bytes) => { responseBytes[user] += bytes; };
const ttl = 1500;
let host, browser;

function decisions(path, ...args) {
  return JSON.parse(execFileSync(binary, ['workspace', 'decisions', '--store', path, ...args],
    { encoding: 'utf8', windowsHide: true }));
}

async function bob(op, value, file = 'bob.json') {
  const args = [cli, host.url, join(root, file), op];
  if (value && op !== 'draft') args.push(value);
  const result = promisify(execFile)(process.execPath, args, {
    env: { ...process.env, LOOP_TOKEN: host.tokens.bob }, windowsHide: true, timeout: 30000,
  });
  result.child.stdin.end(op === 'draft' ? value : '');
  const { stdout } = await result;
  assert.doesNotMatch(stdout, /HIDDEN_SOURCE|alice-private/);
  return JSON.parse(stdout);
}

async function desk() {
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(host.url);
  async function click(selector, status) {
    await page.click(selector);
    await page.waitForFunction(expected => document.querySelector('#status').textContent === expected, status);
  }
  async function login() {
    await page.fill('#token', host.tokens.alice);
    await click('#connect', 'read');
  }
  await login();
  return { page, click, login };
}

try {
  mkdirSync(original);
  seed(binary, store);
  host = await serve({ binary, store, ttl, onResponse });
  browser = await chromium.launch(CHROME_EXECUTABLE ? { executablePath: CHROME_EXECUTABLE } : { channel: 'chrome' });
  const { page, click, login } = await desk();
  const initial = await bob('read');
  assert.equal(await page.textContent('#pin'), initial.pin);
  assert.deepEqual(initial.members.toSorted(), ['alice', 'bob']);
  await page.selectOption('#layout', 'stack');
  await page.context().setOffline(true);
  await page.fill('#text', 'alice-private');
  await click('#draft', 'draft');
  const privateId = await page.inputValue('#drafts');
  await page.context().setOffline(false);
  await page.reload();
  await login();
  assert.equal(await page.inputValue('#layout'), 'stack');
  await page.selectOption('#drafts', privateId);
  assert.equal(await page.inputValue('#text'), 'alice-private');
  assert.equal((await bob('presence')).layout, 'split');
  await click('#read', 'read');
  assert.match(await page.textContent('#present'), /bob/);
  await delay(ttl + 50);
  await click('#read', 'read');
  assert.doesNotMatch(await page.textContent('#present'), /bob/);

  // Bob stays offline while Alice commits a competing edit.
  const old = await bob('draft', 'bob-private');
  await page.click('#latest');
  await page.fill('#text', 'browser edit');
  await click('#draft', 'draft');
  await click('#share', 'share');
  const accept = '#variants button[data-id]';
  // Deliver the request but drop the response after the writer has committed.
  let committed;
  await page.route('**/sync', async route => {
    const response = await route.fetch();
    committed = await response.json();
    await route.abort();
  }, { times: 1 });
  await page.click(accept);
  await page.waitForFunction(() => !['Working…', 'share'].includes(document.querySelector('#status').textContent));
  assert.equal(committed.text, 'browser edit');
  assert.equal(committed.accepted.generation, committed.pin);
  assert.doesNotMatch(JSON.stringify(committed), /HIDDEN_SOURCE|bob-private|alice-private/);
  assert.notEqual(committed.pin, initial.pin);
  await click(accept, 'accept');
  assert.equal(await page.textContent('#pin'), committed.pin);
  assert.equal((await bob('read')).pin, committed.pin);
  await assert.rejects(bob('share', old.selected), error => error.stderr.trim() === 'stale');
  const current = await bob('show');
  assert.equal(current.drafts[0].pin, initial.pin);
  assert.equal(current.drafts[0].text, 'bob-private');
  assert.equal(current.text, 'browser edit');

  await bob('draft', 'browser edit + CLI edit');
  const shared = await bob('share');
  const review = shared.variants.find(v => v.text === 'browser edit + CLI edit');
  assert.equal(review.user, 'bob');
  await click('#read', 'read');
  assert.doesNotMatch(await page.textContent('body'), /HIDDEN_SOURCE|bob-private/);
  await click(accept + '[data-id="' + review.id + '"]', 'accept');
  const final = await bob('read');
  assert.notEqual(final.pin, committed.pin);
  assert.equal(final.text, review.text);
  assert.equal(await page.textContent('#pin'), final.pin);

  await bob('draft', 'late edit');
  const late = (await bob('share')).variants.find(v => v.text === 'late edit');
  await click('#read', 'read');
  await host.revoke('bob');
  await assert.rejects(bob('read'), error => error.stderr.trim() === 'denied');
  await click(accept + '[data-id="' + late.id + '"]', 'denied');
  await click('#read', 'read');
  assert.equal(await page.textContent('#pin'), final.pin);
  assert.equal(await page.textContent('#members'), 'alice');

  // Only the verified accepted archive crosses into the second writer.
  await page.close();
  const oldToken = host.tokens.alice;
  await host.close();
  host = undefined;
  const archive = join(root, 'history.json');
  const { digest } = decisions(store, 'export', '--dest', archive);
  assert.doesNotMatch(readFileSync(archive, 'utf8'), /alice-private|bob-private|late edit/);
  rmSync(original, { recursive: true });
  const restored = join(root, 'restored.db');
  decisions(restored, 'restore', '--archive', archive, '--digest', digest);
  host = await serve({ binary, store: restored, ttl, onResponse });
  const denied = await fetch(new URL('/sync', host.url), {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + oldToken },
    body: JSON.stringify({ op: 'read' }),
  });
  assert.equal(denied.status, 403);
  await denied.text();
  const fresh = await desk();
  const replica = await bob('read', undefined, 'fresh.json');
  assert.equal(replica.pin, final.pin);
  assert.equal(replica.text, final.text);
  assert.equal(await fresh.page.textContent('#pin'), final.pin);
  assert.equal(await fresh.page.textContent('#accepted'), final.text);
  assert.deepEqual(replica.variants, []);
  assert.deepEqual(replica.drafts, []);
  assert.deepEqual(replica.present, []);
  assert.ok(responseBytes.alice > 0 && responseBytes.bob > 0);
  console.log(JSON.stringify({ responseBytes, chrome: browser.version(), initial: initial.pin, retry: committed.pin,
    restored: replica.pin, digest }));
} finally {
  await browser?.close();
  await host?.close();
  rmSync(root, { recursive: true, force: true });
}
