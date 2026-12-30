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
async function start(cmd, args, stream, pattern, cwd, operator) {
  const env = { ...process.env, PORT: '0' };
  for (const key of Object.keys(env)) if (key.startsWith('LOOP_CLOUD_')) delete env[key];
  if (operator) env.LOOP_CLOUD_ADMIN_TOKEN = operator;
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
const serve = (store = 'store', operator) => start(cli, ['cloud', 'serve', '--bind', '127.0.0.1:0', '--data-dir', join(root, store)], 'stderr', /listening on (http:\/\/127\.0\.0\.1:\d+)/, root, operator);
let browser;
try {
  const site = process.env.MARKETPLACE_SITE ? { url: process.env.MARKETPLACE_SITE.replace(/\/$/, '') } :
    await start('bun', ['site/serve.ts'], 'stdout', /Loop docs preview: (http:\/\/127\.0\.0\.1:\d+)/, process.cwd());
  assert.equal(new URL(site.url).hostname, '127.0.0.1', 'Only test loopback builds');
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
    headless: true, executablePath: CHROME_PATH,
    args: ['--disable-background-networking'], ignoreDefaultArgs: ['--disable-back-forward-cache'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  page.setDefaultTimeout(7000);
  const requests = [];
  await page.addInitScript(() => {
    // Count semantic recordings, but keep no frame or credential material.
    const clone = window.structuredClone.bind(window);
    window.audit = { frames: 0, leaked: false };
    window.structuredClone = (value, options) => {
      if (value?.root || value?.sequence) {
        if (value.root) window.audit.frames++;
        window.audit.leaked ||= /lc_[a-f0-9]{64}/i.test(JSON.stringify(value));
      }
      return clone(value, options);
    };
  });
  page.on('request', r => { if (r.url().includes('/api/v1/')) requests.push(r); });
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
  const key = id => panel.locator('[data-loop-key="' + id + '"]');
  const settings = async () => {
    if (!(await label('Registry origin').isVisible())) await panel.getByText('Connection and publishing', { exact: true }).click();
  };
  const search = label('Search by name, purpose or WIT world');
  const market = site.url + '/marketplace/';
  const mounted = async () => {
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'Horizontal overflow');
    assert(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1), 'Panel overflow');
  };
  const connect = async () => {
    await button('Self-hosted registry').click();
    await label('Registry name').fill('Workshop');
    await label('Registry origin').fill(cloud.url);
    await label('Scoped token (optional)').fill(token);
    await button('Connect to registry').click();
    await text('live releases');
    assert.equal(await label('Scoped token (optional)').inputValue(), '');
    assert(!((await panel.innerText()).includes('loop-notes-editor')));
  };
  const snapshot = async file => panel.screenshot({ path: join(evidence, `${file}.png`), animations: 'disabled' });
  await page.goto(market);
  await text('loop-notes-editor');
  assert(!(await panel.innerText()).includes(name));
  for (const width of [1440, 768, 360, 320]) {
    await page.setViewportSize({ width, height: 920 });
    await mounted();
  }
  await page.setViewportSize({ width: 1280, height: 1000 });
  await search.pressSequentially('moth');
  await text('1 / 8 shown');
  assert(await search.evaluate(el => document.activeElement === el));
  await search.fill('unmatched-private-query');
  await text('No matches');
  await button('Clear filters').click();
  await label('Compatibility').selectOption('Example');
  await text('3 / 8 shown');
  await label('Purpose').selectOption('Graphics');
  await text('1 / 8 shown');
  await search.fill('moth');
  await button('Optical press').press('Enter');
  await button('Zoom wings').waitFor();
  const focused = locator => locator.evaluate(el => document.activeElement === el);
  const checkReturn = async () => {
    await text('1 / 8 shown');
    assert.equal(await search.inputValue(), 'moth');
    assert.equal(await label('Compatibility').inputValue(), 'Example');
    assert.equal(await label('Purpose').inputValue(), 'Graphics');
    assert(await focused(button('Optical press')));
  };
  assert(!await page.evaluate(() => JSON.stringify([location.href, history.state]).includes('moth')));
  await page.goBack({ waitUntil: 'commit' });
  await checkReturn();
  await page.goForward();
  await key('back').click();
  await checkReturn();
  // All results returned to the original entry instead of replacing detail
  // with a second copy of the list. The detail is still one Forward away.
  await page.goForward();
  assert(await focused(key('back')));
  await button('Zoom wings').click();
  assert.equal(await button('Show full prints').getAttribute('aria-pressed'), 'true');
  await snapshot('wings');
  await button('Engraving').click();
  assert.equal(new URL(page.url()).searchParams.get('screen'), 'engraving');
  await page.reload();
  assert.equal(await button('Engraving').getAttribute('aria-pressed'), 'true');
  await button('Reset recipe').click();
  assert.equal(await panel.getByRole('link', { name: 'Return to press' }).getAttribute('href'), '../?screen=halftone&register=0');
  await page.goto(market + '?example=press&screen=engraving&register=2');
  assert.equal(await panel.getByRole('link', { name: 'Open in Playground' }).getAttribute('href'), '../playground/?example=press&screen=engraving&register=2');
  await key('back').click();
  await text('8 / 8 shown');
  assert.equal(requests.length, 0);
  await connect();
  await text('0 live releases');
  await settings();
  await label('Organization').fill('workshop');
  await panel.getByText('Publish a Wasm release', { exact: true }).click();
  const publish = async (release, bytes, cap = '') => {
    await label('Name').fill(release);
    await label('WIT world').fill('invoke-v1');
    await label('Requested capabilities (comma-separated)').fill(cap);
    await label('Wasm file (up to 1 MiB)').setInputFiles({ name: 'example.wasm', mimeType: 'application/wasm', buffer: bytes });
    await button('Publish to registry').click();
    await text(release + '@0.1.0');
  };
  await label('Name').fill('illegal-world');
  await label('WIT world').fill('abc#界');
  await label('Wasm file (up to 1 MiB)').setInputFiles({ name: 'example.wasm', mimeType: 'application/wasm', buffer: wasm });
  const beforePublish = requests.length;
  await button('Publish to registry').click();
  assert.match(await label('WIT world').evaluate(el => el.validationMessage), /1–128 ASCII/);
  assert.equal(requests.length, beforePublish);
  await publish('header-only', Buffer.from([0,97,115,109,1,0,0,0]));
  await button('Run Sandboxed Preview').click();
  await text('INSPECTION ONLY');
  await publish(name, wasm, 'demo:store/read');
  await panel.getByText('Publish a Wasm release', { exact: true }).click();
  await button('Refresh releases').click();
  await search.fill(name);
  await search.press('Tab');
  await text('1 / 2 shown');
  await button(name).press('Enter');
  await button('Run Sandboxed Preview').click();
  await text('Not run. Missing: demo:store/read');
  await button('Approve demo:store/read').click();
  await button('Run Sandboxed Preview').click();
  await text('EXECUTED');
  await snapshot('executed');
  const [original] = (await api(`components?q=${name}`, token)).components;
  assert.equal(original.digest, digest);
  await button('Fork to registry').click();
  await text(name + '-fork@');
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
  await button(name + '-fork').click();
  await button('Fetch and verify bytes').click();
  await text(`Verified ${wasm.length} bytes`);
  await page.setViewportSize({ width: 390, height: 960 });
  await snapshot('restart');
  assert(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await settings();
  await label('Organization').fill('workshop');
  await panel.getByText('Publish a Wasm release', { exact: true }).click();
  await label('Wasm file (up to 1 MiB)').setInputFiles({ name: 'example.wasm', mimeType: 'application/wasm', buffer: wasm });
  await label('Scoped token (optional)').fill('invalid-for-this-registry');
  await button('Connect to registry').click();
  await text('Access denied');
  await connect();
  assert.equal(await label('Organization').inputValue(), '');
  assert.equal(await label('Wasm file (up to 1 MiB)').evaluate(el => el.files.length), 0);
  // Valid individually, but duplicating each ID in text and its accessible
  // button label puts the selected review over the DOM's UTF-8 frame limit.
  const ids = Array.from({ length: 64 }, (_, i) => '界'.repeat(254) + String(i).padStart(2, '0'));
  const { component: large } = await api('components', token, {
    org_slug: 'workshop', project_slug: 'default', name: 'multibyte-review', version: '1.0.0',
    wit_world: 'invoke-v1', requested_capabilities: ids, wasm_base64: wasm.toString('base64'), expected_sha256: digest,
  });
  assert.deepEqual(large.requested_capabilities, ids);
  await button('Refresh releases').click();
  await button('multibyte-review').click();
  await text(`Release ${large.release_id} cannot be reviewed`);
  await text('complete review exceeds the display budget');
  assert.equal(await panel.locator('[data-loop-key^="cap-toggle:"]').count(), 0);
  for (const action of ['Run Sandboxed Preview', 'Fetch and verify bytes', 'Fork to registry']) {
    assert.equal(await button(action).count(), 0);
  }
  const longGrants = Array.from({ length: 64 }, (_, i) => '界'.repeat(100) + i);
  for (const [title, grants] of [['   ', []], ['large-denial', longGrants]]) {
    await api('components', token, {
      org_slug: 'workshop', project_slug: 'default', name: title, version: '1.0.0',
      wit_world: 'invoke-v1', requested_capabilities: grants, wasm_base64: wasm.toString('base64'), expected_sha256: digest,
    });
  }
  await button('Refresh releases').click();
  await button('(unnamed)').waitFor();
  await button('large-denial').click();
  await button('Run Sandboxed Preview').click();
  await text('DENIED — Not run. Missing 64 approvals');
  assert.deepEqual(JSON.parse(await panel.locator('.market-receipt').innerText()).denied_capabilities, longGrants);
  assert.equal(await panel.locator('[data-loop-key^="cap-toggle:"]').count(), 64);
  await mounted();
  await button('Fetch and verify bytes').click();
  await text('VERIFIED — Verified');
  const selectHealthy = async () => {
    if (await key('back').count()) await key('back').click();
    await button(name).click();
    await text(`release ${original.release_id}`);
    await text('demo:store/read: DENIED');
  };
  await selectHealthy();
  await button('Approve demo:store/read').click();
  await button('Run Sandboxed Preview').click();
  await text('EXECUTED');
  const audit = await page.evaluate(() => window.audit);
  assert(audit.frames > 12 && !audit.leaked);

  // Navigate with a live token, approval and file. A reload must not mask
  // missing pagehide disposal, even if this Chrome declines to cache the page.
  await settings();
  await label('Organization').fill('workshop');
  await panel.getByText('Publish a Wasm release', { exact: true }).click();
  await label('Wasm file (up to 1 MiB)').setInputFiles({ name: 'example.wasm', mimeType: 'application/wasm', buffer: wasm });
  await panel.evaluate(root => {
    const file = root.querySelector('input[type=file][accept=".wasm"]');
    window.addEventListener('pagehide', () => {
      sessionStorage.setItem('workbench-disposed', String(!file.files.length && !root.childElementCount));
    }, { once: true });
    window.addEventListener('pageshow', event => { root.dataset.restored = String(event.persisted); }, { once: true });
  });
  await page.goto(`${site.url}/docs/quickstart.html`);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('workbench-disposed')), 'true');
  await page.goBack({ waitUntil: 'commit' });
  await text('loop-notes-editor');
  const restored = await panel.getAttribute('data-restored') === 'true';
  const checkDisconnected = async () => {
    await button('Self-hosted registry').click();
    await button('Connect to registry').waitFor();
    assert.equal(await label('Scoped token (optional)').inputValue(), '');
    assert.equal(await label('Wasm file (up to 1 MiB)').evaluate(el => el.files.length), 0);
    assert.equal(await label('Organization').isVisible(), false);
    assert(!(await panel.innerText()).includes(name));
  };
  await checkDisconnected();
  await connect();
  await button('multibyte-review').click();
  await text('cannot be reviewed');
  await button('Built-in').click();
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
  // The same release ID, digest and metadata on TWO real origins. Use raw
  // export bytes: reserializing the bundle in JS can corrupt its checksum.
  const operator = randomUUID();
  const second = await serve('second', operator);
  const bundle = await fetch(cloud.url + '/api/v1/export', {
    method: 'POST', headers: { authorization: 'Bearer ' + org.token, 'content-type': 'application/json' },
    body: JSON.stringify({ org_slug: 'workshop' }), redirect: 'error',
  });
  assert.ok(bundle.ok, 'Real registry export failed: HTTP ' + bundle.status);
  const imported = await fetch(second.url + '/api/v1/import', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-loop-admin-token': operator }, redirect: 'error',
    body: '{"bundle":' + await bundle.text() + ',"issue_admin_token":true}',
  });
  assert.ok(imported.ok, 'Real registry import failed');
  const destination = await imported.json();
  const reader = await fetch(second.url + '/api/v1/tokens', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + destination.token },
    body: JSON.stringify({ label: 'reader', scopes: ['read'] }),
  });
  assert.ok(reader.ok);
  const { token: otherToken } = await reader.json();
  assert(otherToken && otherToken !== token);
  await button('Approve demo:store/read').click();
  await settings();
  await label('Registry name').fill('Mirror');
  await label('Registry origin').fill(second.url);
  assert.equal(await label('Scoped token (optional)').inputValue(), '');
  assert(!(await panel.innerText()).includes(name));
  await button('Connect to registry').click();
  await text('0 live releases');
  await settings();
  assert(!(await panel.innerText()).includes(name));
  await label('Scoped token (optional)').fill(otherToken);
  await button('Connect to registry').click();
  await text('6 live releases');
  await search.fill('unmatched-private-query');
  await text('No matches');
  assert.equal(page.url(), market);
  assert.equal(await page.evaluate(() => history.state), null);
  await button('Clear filters').click();
  await selectHealthy();
  assert.equal(page.url(), market);
  assert.equal(await page.evaluate(() => history.state), null);
  await button('Run Sandboxed Preview').click();
  await text('Not run. Missing');
  await button('Fetch and verify bytes').click();
  await text('Verified ' + wasm.length + ' bytes');
  await settings();
  await label('Choose registry').selectOption(cloud.url);
  assert(!(await panel.innerText()).includes(name));
  await label('Scoped token (optional)').fill(token);
  await button('Connect to registry').click();
  await text('6 live releases');
  await selectHealthy();
  for (const req of requests) {
    const target = new URL(req.url());
    const auth = req.headers()['authorization'];
    assert(!target.searchParams.get('q') && !req.url().includes(token));
    if (target.origin === second.url) assert(!auth || auth === 'Bearer ' + otherToken);
    else assert(!auth || auth !== 'Bearer ' + otherToken);
  }
  assert.equal(await page.evaluate(() => window.audit.leaked), false);
  // Delay a genuine reply and switch away mid-refresh. A stale catalog (or
  // abort error) must not restore its release, approval or credential.
  let resume;
  const hold = new Promise(resolve => { resume = resolve; });
  const outgoing = page.waitForRequest(r => r.url().includes('/components?'));
  await page.route('**/api/v1/components?*', async route => {
    const response = await route.fetch();
    await hold;
    await route.fulfill({ response }).catch(() => {});
  }, { times: 1 });
  await button('Refresh releases').click();
  await outgoing;
  await button('Built-in').click();
  resume();
  await text('loop-notes-editor');
  await checkDisconnected();
  await connect();
  await selectHealthy();
  // Negative and oversized controls only. No successful release operation is stubbed.
  await page.route('**/api/v1/preview?*', route => route.fulfill({ json: { ok: true } }));
  await button('Run Sandboxed Preview').click();
  await text('Invalid registry response');
  await page.route('**/api/v1/components?*', route => route.fulfill({ json: { components: 'invalid' } }));
  await label('Scoped token (optional)').fill(token);
  await button('Connect to registry').click();
  await text('Invalid registry response');
  assert(!(await panel.innerText()).includes('live releases'));
  const many = Array.from({ length: 520 }, (_, i) => ({
    ...original, release_id: i.toString(16).padStart(32, '0'), name: i ? `item-${i}` : 'x'.repeat(5000),
  }));
  await page.unroute('**/api/v1/components?*');
  await page.route('**/api/v1/components?*', route => route.fulfill({ json: { components: many } }));
  await label('Scoped token (optional)').fill(token);
  await button('Connect to registry').click();
  await panel.locator('[data-loop-key^="open:"]').first().click();
  await text('cannot be reviewed');
  assert.equal(await button('Run Sandboxed Preview').count(), 0);
  await key('back').click();
  await button('Next releases').click();
  await text('31–60 of 520');
  await button('Previous releases').click();
  await text('1–30 of 520');
  await button('Built-in').click();
  await button('Notes editor').click();
  await button('Simulate grant check').click();
  await text('E_CAPABILITY_DENIED');
  await button('Approve loop:document-tool/documents').click();
  await button('Approve loop:ui/surface').click();
  await button('Simulate grant check').click();
  await text('No Component ran');
  await button('Fork in Playground').click();
  const editor = label('Playground Source');
  const compare = button('Check & compare');
  const activate = button('Activate draft');
  const rollback = button('Roll back');
  const seed = await editor.inputValue();
  const changed = seed.replace('scratch-note.md', 'private-draft.md');
  assert(await focused(editor));
  assert(!await key('review').isVisible());
  for (const width of [360, 768, 1440]) {
    await page.setViewportSize({ width, height: 920 });
    await mounted();
    await snapshot(`source-desk-${width}`);
  }
  await compare.click();
  await text('No changes.');
  await editor.fill('  ');
  assert(await activate.isDisabled());
  await compare.click();
  await text('Enter nonblank source');
  await editor.fill(changed);
  await label('Capability ID').fill('loop:time/clock');
  await button('Add request').click();
  await compare.click();
  await text('Checked 3 substitute providers');
  assert((await key('pg-draft-source-diff').innerText()).includes('+   const doc'));
  assert((await key('pg-draft-cap-diff').innerText()).includes('+ loop:time/clock'));
  await snapshot('source-comparison');
  await activate.click();
  await text('Activated #2 locally');
  const unsaved = changed + '\n// unsaved';
  await editor.fill(unsaved);
  await page.goBack({ waitUntil: 'commit' });
  await button('Resume in Playground').waitFor();
  assert(await focused(button('Resume in Playground')));
  await key('back').click();
  await text('Resume local draft');
  assert(await focused(button('Notes editor')));
  await button('Notes editor').click();
  await button('Resume in Playground').click();
  assert.equal(await editor.inputValue(), unsaved);
  assert(await rollback.isEnabled());
  assert(!await page.evaluate(() => JSON.stringify([location.href, history.state]).includes('private-draft')));
  const decide = async (control, accept, pattern) => {
    const dialog = page.waitForEvent('dialog');
    const click = control.click();
    const question = await dialog;
    assert.match(question.message(), pattern);
    if (accept) await question.accept(); else await question.dismiss();
    await click;
  };
  await decide(rollback, false, /discard/);
  assert.equal(await editor.inputValue(), unsaved);
  await decide(rollback, true, /discard/);
  await text('Rolled back');
  assert.equal(await editor.inputValue(), seed);
  assert(await rollback.isDisabled());
  assert.equal(await key('pg-cap-label-2').count(), 0);
  await key('pg-back').click();
  await key('back').click();
  await button('Semantic counter').click();
  await button('Fork in Playground').click();
  assert((await editor.inputValue()).includes('renderFrame'));
  assert.equal(await key('pg-cap-label-0').innerText(), 'loopkit:ui/surfaces');
  await editor.fill(unsaved);
  await decide(button('Self-hosted registry'), false, /discards all local drafts/);
  assert.equal(await editor.inputValue(), unsaved);
  await decide(button('Self-hosted registry'), true, /discards all local drafts/);
  await button('Connect to registry').waitFor();
  assert.equal(await panel.locator('textarea').count(), 0);
  await button('Built-in').click();
  await button('Notes editor').click();
  await button('Fork in Playground').click();
  await text('Active #1');
  assert.equal(await editor.inputValue(), seed);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ name, digest, releases: components.length, original: original.release_id, fork: fork.release_id,
    bfcacheRestored: restored, origins: [cloud.url, second.url], audit, evidence }));
} finally {
  try { await browser?.close(); } finally {
    await Promise.all([...children].map(stop));
    assert(resolve(root).startsWith(join(resolve(tmpdir()), 'loop-marketplace-')));
    await rm(root, { recursive: true, force: true });
  }
}
