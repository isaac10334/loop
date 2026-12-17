/** Real Chrome + disposable registries. Run from the checkout after docs:build. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';

const { PLAYWRIGHT_MODULE, LOOP_TEST_BINARY, CHROME_PATH } = process.env;
assert(PLAYWRIGHT_MODULE && LOOP_TEST_BINARY, 'Provide PLAYWRIGHT_MODULE and LOOP_TEST_BINARY');
const { chromium } = await import(PLAYWRIGHT_MODULE);
const cli = resolve(LOOP_TEST_BINARY);
const wasm = execFileSync('wasm-tools', ['parse', 'crates/loop-cloud/tests/echo.wat']);
const digest = createHash('sha256').update(wasm).digest('hex');
const name = `echo-${randomUUID().slice(0, 8)}`;
const root = await mkdtemp(join(tmpdir(), 'loop-marketplace-'));
const evidence = resolve(process.env.MARKETPLACE_EVIDENCE ?? `target/marketplace-${Date.now()}`);
await mkdir(evidence, { recursive: true });
const children = new Set();
async function start(cmd, args, stream, pattern, cwd) {
  const env = { ...process.env, PORT: '0' };
  for (const key of Object.keys(env)) if (key.startsWith('LOOP_CLOUD_')) delete env[key];
  const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  const lines = createInterface({ input: child[stream] });
  try {
    const url = await new Promise((accept, reject) => {
      const timer = setTimeout(() => reject(Error('Service startup timed out')), 15000);
      child.once('error', reject);
      child.once('exit', () => { clearTimeout(timer); reject(Error('Service exited before readiness')); });
      lines.on('line', line => {
        const address = line.match(pattern)?.[1];
        if (address) { clearTimeout(timer); accept(address); }
      });
    });
    return { child, url };
  } finally { lines.close(); child.stdout.resume(); child.stderr.resume(); }
}
async function stop(child) {
  if (child.exitCode === null && child.signalCode === null) {
    const closed = once(child, 'close');
    child.kill();
    await closed;
  }
  children.delete(child);
}
const serve = () => start(cli, ['cloud', 'serve', '--bind', '127.0.0.1:0', '--data-dir', join(root, 'store')], 'stderr', /listening on (http:\/\/127\.0\.0\.1:\d+)/, root);
let browser;
try {
  const site = await start('bun', ['site/serve.ts'], 'stdout', /Loop docs preview: (http:\/\/127\.0\.0\.1:\d+)/, process.cwd());
  let cloud = await serve();
  const api = async (path, token, body) => {
    const reply = await fetch(`${cloud.url}/api/v1/${path}`, {
      headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
      ...(body && { method: 'POST', body: JSON.stringify(body) }), redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    assert.equal(reply.ok, true, `Registry ${path}: HTTP ${reply.status}`);
    return reply.json();
  };
  const org = await api('orgs', null, { slug: 'workshop', display_name: 'Workshop' });
  const { token } = await api('tokens', org.token, { label: 'browser', scopes: ['read', 'write'] });
  assert(token);
  browser = await chromium.launch({
    headless: true, executablePath: CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    args: ['--disable-background-networking'], ignoreDefaultArgs: ['--disable-back-forward-cache'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const panel = page.locator('#loop-workbench-root');
  const button = name => panel.getByRole('button', { name, exact: true });
  const label = name => panel.getByLabel(name, { exact: true });
  const text = async value => {
    try { await panel.getByText(value, { exact: false }).first().waitFor({ timeout: 12000 }); }
    catch (error) {
      console.error('Last status:', await panel.locator('[data-loop-key=cloud-status-metric]').allTextContents(), errors);
      throw error;
    }
  };
  const connect = async () => {
    await label('Registry origin').fill(cloud.url);
    await label('Scoped token (optional)').fill(token);
    await button('Connect Live Cloud').click();
    await text('live releases');
    assert.equal(await label('Scoped token (optional)').inputValue(), '');
    assert(!((await panel.innerText()).includes('loop-notes-editor')));
  };
  const snapshot = async file => panel.screenshot({ path: join(evidence, `${file}.png`), animations: 'disabled' });
  await page.goto(`${site.url}/#cloud-workbench`);
  await text('loop-notes-editor');
  assert(!(await panel.innerText()).includes(name));
  await connect();
  await text('0 live releases');
  await label('Organization').fill('workshop');
  await panel.locator('summary').click();
  const publish = async (release, bytes, cap = '') => {
    await label('Name').fill(release);
    await label('WIT world').fill('invoke-v1');
    await label('Requested capabilities (comma-separated)').fill(cap);
    await label('Wasm file (up to 1 MiB)').setInputFiles({ name: 'example.wasm', mimeType: 'application/wasm', buffer: bytes });
    await button('Publish to registry').click();
    await text(`Selected: ${release}@`);
  };
  await publish('header-only', Buffer.from([0,97,115,109,1,0,0,0]));
  await button('Run Sandboxed Preview').click();
  await text('INSPECTION ONLY');
  await publish(name, wasm, 'demo:store/read');
  await panel.locator('summary').click();
  await button('Refresh releases').click();
  const search = label('Filter by component name or WIT world');
  await search.fill(name);
  await search.press('Tab');
  await text('1 / 2 shown');
  await panel.getByRole('listitem').filter({ hasText: name }).press('Enter');
  await button('Run Sandboxed Preview').click();
  await text('Not run. Missing: demo:store/read');
  await button('Approve demo:store/read').click();
  await button('Run Sandboxed Preview').click();
  await text('EXECUTED');
  await snapshot('executed');
  const [original] = (await api(`components?q=${name}`, token)).components;
  assert.equal(original.digest, digest);
  await button('Fork to registry').click();
  await text(`Selected: ${name}-fork@`);
  await text(`from ${original.release_id}`);
  await text('demo:store/read: DENIED');
  await stop(cloud.child);
  await button('Refresh releases').click();
  await text('Offline or unreachable');
  assert(!(await panel.innerText()).includes(name));
  cloud = await serve();
  await page.reload();
  await connect();
  const { components } = await api(`components?q=${name}`, token);
  assert.equal(components.length, 2);
  assert.deepEqual(components.find(r => r.release_id === original.release_id), original);
  const fork = components.find(r => r.forked_from_release_id === original.release_id);
  assert.equal(fork.digest, digest);
  await panel.getByRole('listitem').filter({ hasText: `${name}-fork` }).click();
  await button('Fetch and verify bytes').click();
  await text(`Verified ${wasm.length} bytes`);
  await page.setViewportSize({ width: 390, height: 960 });
  await snapshot('restart');
  assert(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await label('Organization').fill('workshop');
  await panel.locator('summary').click();
  await label('Wasm file (up to 1 MiB)').setInputFiles({ name: 'example.wasm', mimeType: 'application/wasm', buffer: wasm });
  await label('Scoped token (optional)').fill('invalid-for-this-registry');
  await button('Connect Live Cloud').click();
  await text('Access denied');
  await connect();
  assert.equal(await label('Organization').inputValue(), '');
  assert.equal(await panel.locator('input[type=file]').evaluate(el => el.files.length), 0);
  // Valid individually, but duplicating each ID in text and its accessible
  // button label puts the selected review over the DOM's UTF-8 frame limit.
  const ids = Array.from({ length: 64 }, (_, i) => '界'.repeat(254) + String(i).padStart(2, '0'));
  const { component: large } = await api('components', token, {
    org_slug: 'workshop', project_slug: 'default', name: 'multibyte-review', version: '1.0.0',
    wit_world: 'invoke-v1', requested_capabilities: ids, wasm_base64: wasm.toString('base64'), expected_sha256: digest,
  });
  assert.deepEqual(large.requested_capabilities, ids);
  await button('Refresh releases').click();
  await text(`Release ${large.release_id} cannot be reviewed`);
  await text('complete review exceeds the display budget');
  assert.equal(await panel.locator('[data-loop-key^="cap-toggle-"]').count(), 0);
  for (const action of ['Run Sandboxed Preview', 'Fetch and verify bytes', 'Fork to registry']) {
    assert.equal(await button(action).count(), 0);
  }
  const selectHealthy = async () => {
    await panel.getByRole('listitem').filter({ hasText: new RegExp(`${name}(?:@| · )`) }).click();
    await text(`release ${original.release_id}`);
    await text('demo:store/read: DENIED');
  };
  await selectHealthy();
  await button('Approve demo:store/read').click();
  await button('Run Sandboxed Preview').click();
  await text('EXECUTED');

  // Navigate with a live token, approval and file. A reload must not mask
  // missing pagehide disposal, even if this Chrome declines to cache the page.
  await label('Organization').fill('workshop');
  await panel.locator('summary').click();
  await label('Wasm file (up to 1 MiB)').setInputFiles({ name: 'example.wasm', mimeType: 'application/wasm', buffer: wasm });
  await panel.evaluate(root => {
    const file = root.querySelector('input[type=file]');
    window.addEventListener('pagehide', () => {
      sessionStorage.setItem('workbench-disposed', String(!file.files.length && !root.childElementCount));
    }, { once: true });
    window.addEventListener('pageshow', event => { root.dataset.restored = String(event.persisted); }, { once: true });
  });
  await page.goto(`${site.url}/docs/quickstart.html`);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('workbench-disposed')), 'true');
  await page.goBack({ waitUntil: 'commit' });
  await text('Offline examples');
  const restored = await panel.getAttribute('data-restored') === 'true';
  const checkDisconnected = async () => {
    await button('Connect Live Cloud').waitFor();
    assert.equal(await label('Scoped token (optional)').inputValue(), '');
    assert.equal(await panel.locator('input[type=file]').evaluate(el => el.files.length), 0);
    assert.equal(await label('Organization').isVisible(), false);
    assert(!(await panel.innerText()).includes(name));
  };
  await checkDisconnected();
  await connect();
  await text(`Release ${large.release_id} cannot be reviewed`);
  await button('Disconnect and use examples').click();
  await checkDisconnected();
  await connect();
  await selectHealthy();
  if (!restored) {
    // Exercise the persisted transition handlers separately, not as evidence of a cache hit.
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await checkDisconnected();
    await connect();
    await selectHealthy();
  }
  // Negative and oversized controls only. No successful release operation is stubbed.
  await page.route('**/api/v1/preview?*', route => route.fulfill({ json: { ok: true } }));
  await button('Run Sandboxed Preview').click();
  await text('Invalid registry response');
  await page.route('**/api/v1/components?*', route => route.fulfill({ json: { components: 'invalid' } }));
  await label('Scoped token (optional)').fill(token);
  await button('Connect Live Cloud').click();
  await text('Invalid registry response');
  assert(!(await panel.innerText()).includes('live releases'));
  const many = Array.from({ length: 520 }, (_, i) => ({
    ...original, release_id: i.toString(16).padStart(32, '0'), name: i ? `item-${i}` : 'x'.repeat(5000),
  }));
  await page.unroute('**/api/v1/components?*');
  await page.route('**/api/v1/components?*', route => route.fulfill({ json: { components: many } }));
  await label('Scoped token (optional)').fill(token);
  await button('Connect Live Cloud').click();
  await text('cannot be reviewed');
  assert.equal(await button('Run Sandboxed Preview').count(), 0);
  await button('Next releases').click();
  await text('31–60 of 520');
  await button('Previous releases').click();
  await text('1–30 of 520');
  await button('Disconnect and use examples').click();
  await button('Simulate grant check').click();
  await text('No Component ran');
  await button('Fork in Playground').click();
  await button('Checked Build & Diff').click();
  await button('Activate Draft').click();
  await button('Rollback Previous').click();
  await text('Rolled back');
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ name, digest, releases: components.length, original: original.release_id, fork: fork.release_id, bfcacheRestored: restored, evidence }));
} finally {
  try { await browser?.close(); } finally {
    await Promise.all([...children].map(stop));
    await rm(root, { recursive: true, force: true });
  }
}
