// Run against the dashboard embedded in a freshly built CLI. No external registry.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const { LOOP_TEST_BINARY, PLAYWRIGHT_MODULE, CHROME_PATH } = process.env;
if (!LOOP_TEST_BINARY) throw Error('Set LOOP_TEST_BINARY to the CLI containing the dashboard');
const { chromium } = await import(PLAYWRIGHT_MODULE ?? 'playwright');
const evidence = resolve(process.env.DASHBOARD_EVIDENCE ?? `target/dashboard-${randomUUID()}`);
await mkdir(dirname(evidence), { recursive: true });
await mkdir(evidence);
const echo = execFileSync('wasm-tools', ['parse', 'crates/loop-cloud/tests/echo.wat']);
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith('LOOP_CLOUD_')) delete env[key];
const parent = resolve(tmpdir());
const root = await mkdtemp(join(parent, 'loop-dashboard-'));
const servers = [];
async function serve(directory, extraEnv = {}) {
  const server = spawn(resolve(LOOP_TEST_BINARY), ['cloud', 'serve', '--bind', '127.0.0.1:0', '--data-dir', join(root, directory)],
    { cwd: root, env: { ...env, ...extraEnv }, stdio: ['ignore', 'ignore', 'pipe'] });
  servers.push(server);
  const lines = createInterface({ input: server.stderr });
  return new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(Error('Cloud startup timeout')), 15000);
    server.once('error', err => { clearTimeout(timer); fail(err); });
    server.once('exit', () => { clearTimeout(timer); fail(Error('Cloud exited before binding')); });
    lines.on('line', line => {
      const address = line.match(/listening on (http:\/\/127\.0\.0\.1:\d+)$/)?.[1];
      if (address) { clearTimeout(timer); ok(address); }
    });
  });
}
let browser;
try {
  const url = await serve('source');
  const api = async (path, token, body) => {
    const response = await fetch(`${url}/api/v1/${path}`, {
      headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
      method: body ? 'POST' : 'GET', ...(body && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    assert(response.ok, `HTTP ${response.status} for ${path}`);
    return response.json();
  };
  const owner = await api('orgs', null, { slug: 'local', display_name: 'Field lab' });
  const { token } = await api('tokens', owner.token, { label: 'reviewer', scopes: ['read'] });
  assert(token);
  const name = `echo-${randomUUID().slice(0, 8)}`;
  const publish = async (name, wasm, requested_capabilities) => (await api('components', owner.token, {
    org_slug: 'local', project_slug: 'default', name, version: '1.0.0', wit_world: 'demo:notes/world',
    requested_capabilities, wasm_base64: wasm.toString('base64'), expected_sha256: createHash('sha256').update(wasm).digest('hex'),
  })).component;
  const original = await publish(name, echo, ['example:read']);
  const { component: fork } = await api(`components/${original.digest}/fork?release_id=${original.release_id}`, owner.token, {
    target_org_slug: 'local', target_project_slug: 'default', new_name: `${name}-fork`, new_version: '1.0.0',
  });
  const sibling = await publish(`${name}-write`, echo, ['example:write']);
  const inspected = await publish('header-only', Buffer.from('AGFzbQEAAAA=', 'base64'), []);
  assert.equal(original.digest, fork.digest);
  assert.equal(original.digest, sibling.digest);
  assert.equal(new Set([original.release_id, fork.release_id, sibling.release_id]).size, 3);
  browser = await chromium.launch({ ...(CHROME_PATH ? { executablePath: CHROME_PATH } : { channel: 'chrome' }), headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 940 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const key = id => page.locator(`[data-loop-key="${id}"]`);
  const bearer = page.locator('#dashboard-token');
  const settled = () => page.waitForFunction(() => document.querySelector('#loop-cloud-root:not([inert]) [data-loop-key="btn:connect"]'));
  const click = async id => { await key(id).click(); await settled(); };
  const select = async row => {
    const item = key(`comp:row:${row.release_id}`);
    await item.focus();
    await item.press('Enter');
    await settled();
    assert((await key('comp-detail:id').innerText()).includes(`release ${row.release_id}`));
    assert.equal(await page.getByText(/^▶ /).count(), 1);
  };
  const field = async (input, value) => {
    await input.fill(value);
    await input.press('Tab');
    await settled();
  };
  const screenshot = async file => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'horizontal overflow');
    await page.screenshot({ fullPage: true, mask: [bearer], path: join(evidence, `${file}.png`) });
  };
  const previews = [];
  async function preview(row, grants, outcome) {
    const reply = page.waitForResponse(response => response.url().startsWith(`${url}/api/v1/preview`));
    await click('btn:preview-component');
    const response = await reply;
    assert.equal(response.status(), 200);
    assert.equal(new URL(response.url()).searchParams.get('release_id'), row.release_id);
    assert.deepEqual(response.request().postDataJSON(), { digest: row.digest, input_json: {}, granted_capabilities: grants });
    const receipt = await response.json();
    assert.equal(receipt.release_id, row.release_id);
    assert.equal(receipt.outcome, outcome);
    assert.equal(receipt.ok, outcome !== 'denied');
    if (outcome === 'executed') { assert(receipt.fuel_used > 0); assert.deepEqual(receipt.output, {}); }
    else assert.equal(receipt.fuel_used, 0);
    assert((await key('preview:title').innerText()).startsWith(outcome.replace('_', ' ').toUpperCase()));
    previews.push([row.release_id, receipt.outcome, receipt.fuel_used]);
  }
  const approve = async capability => {
    await click('btn:review');
    const toggle = page.getByRole('checkbox', { name: `Approve ${capability}`, exact: true });
    assert(!await toggle.isChecked());
    await toggle.click();
    await settled();
    assert(await toggle.isChecked());
    await click('btn:back');
  };
  // RecordingSurface clones both frames and events. Count copies, never retain
  // their data or print credentials in a failing assertion.
  await page.addInitScript(() => {
    const clone = window.structuredClone.bind(window);
    const audit = window.dashboardAudit = { frames: 0, events: 0, leaked: false };
    window.structuredClone = (value, options) => {
      if (value?.root?.key === 'app:root' || (Number.isInteger(value?.revision) && Number.isInteger(value?.sequence))) {
        if (value.root) audit.frames++; else audit.events++;
        audit.leaked ||= /lc_[a-f0-9]{64}/.test(JSON.stringify(value));
      }
      return clone(value, options);
    };
  });
  const checkRecording = async () => {
    const { frames, events, leaked } = await page.evaluate(() => window.dashboardAudit);
    assert(frames && events, 'Did not observe semantic frames and events');
    assert(!leaked, 'Bearer entered a semantic frame or event');
  };
  await page.goto(`${url}/dashboard`);
  await settled();
  assert.equal(await page.getByRole('row').count(), 0);
  assert.equal(await bearer.getAttribute('type'), 'password');
  assert.equal(await bearer.getAttribute('data-loop-key'), null);
  assert.equal(await bearer.getAttribute('autocomplete'), 'off');
  // A cancelled press must not connect. The first click commits the active field.
  await bearer.fill(token);
  const connect = key('btn:connect');
  await connect.hover();
  await page.mouse.down();
  await page.mouse.move(0, 0);
  await page.mouse.up();
  await settled();
  assert.equal(await page.getByRole('row').count(), 0);
  await click('btn:connect');
  assert.equal(await page.getByRole('row').count(), 4);
  assert(!await bearer.evaluate(input => input.hasAttribute('value')), 'Credential persisted in markup');
  assert.equal(await key('input:token').count(), 0);
  assert.equal(await key('btn:preview-component').count(), 0);
  await select(fork);
  const detail = page.waitForResponse(r => r.url() === `${url}/api/v1/components/${fork.digest}?release_id=${fork.release_id}`);
  await click('btn:inspect-lineage');
  assert.equal((await detail).status(), 200);
  assert.equal(await key('lineage:node:id:0').innerText(), fork.release_id);
  assert.equal(await key('lineage:node:id:1').innerText(), original.release_id);
  await screenshot('lineage');
  await click('btn:jump-parent');
  assert.equal(await key('lineage:node:id:0').innerText(), original.release_id);
  assert.equal(await key('lineage:node:id:1').count(), 0);
  await click('btn:back');
  await select(fork);
  await preview(fork, [], 'denied');
  await screenshot('denied');
  await approve('example:read');
  await publish('new-entry', echo, []);
  await click('btn:refresh-components');
  assert((await key('comp-detail:id').innerText()).includes(fork.release_id));
  await preview(fork, [], 'denied');
  await approve('example:read');
  await select(sibling);
  await preview(sibling, [], 'denied');
  await select(fork);
  await approve('example:read');
  await preview(fork, ['example:read'], 'executed');
  await screenshot('executed');
  await preview(fork, [], 'denied');
  await select(inspected);
  await preview(inspected, [], 'inspection_only');
  await page.setViewportSize({ width: 390, height: 844 });
  await screenshot('inspection');
  await page.setViewportSize({ width: 1280, height: 940 });

  // Fault injection only: replace the identity on a real HTTP 200 response.
  await select(fork);
  await page.route('**/api/v1/preview?*', async route => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), release_id: original.release_id } });
  }, { times: 1 });
  await click('btn:preview-component');
  assert.match(await key('banner:error').innerText(), /Invalid registry response/);
  assert.equal(await key('preview:title').count(), 0);
  await click('btn:connect');
  await select(fork);
  await approve('example:read');
  await field(bearer, 'invalid');
  assert.equal(await page.getByRole('row').count(), 0);
  await click('btn:connect');
  assert.match(await key('banner:error').innerText(), /Access denied/);
  await field(bearer, token);
  await click('btn:connect');
  await select(fork);
  await preview(fork, [], 'denied');
  // /builds has organization scope. A filter for a different public catalog
  // must not show this token's private jobs under another tenant's header.
  const other = await api('orgs', null, { slug: 'outsider', display_name: 'Another lab' });
  assert(other.org.id !== owner.org.id);
  const { job } = await api('builds', owner.token, {
    org_slug: 'local', project_slug: 'default', idempotency_key: `pending-${name}`,
    source_name: 'local-only', wit_world: 'demo:notes/world',
  });
  await click('btn:connect');
  await click('tabs:btn:builds');
  assert((await key('app:main').innerText()).includes(job.id));
  await field(key('input:org'), 'outsider');
  await click('btn:connect');
  await click('tabs:btn:builds');
  assert(!(await key('app:main').innerText()).includes(job.id), 'Job exposed under mismatched tenant');
  assert.equal(await page.locator('[data-loop-key^="btn:cancel-build:"]').count(), 0);
  assert.match(await key('builds:none').innerText(), /Jobs unavailable/);
  await field(key('input:org'), 'local');
  await click('btn:connect');
  const blocked = await publish('ambiguous', echo, ['demo:read notes', 'demo:read  notes']);
  await click('btn:refresh-components');
  await select(blocked);
  assert(await key('btn:preview-component').isDisabled());
  await click('btn:review');
  assert.equal(await page.getByRole('checkbox').count(), 0);
  await click('btn:back');

  // Simulate a migrated digest-only parent. Never show an inferred grandparent.
  const { component: nested } = await api(`components/${fork.digest}/fork?release_id=${fork.release_id}`, owner.token, {
    target_org_slug: 'local', target_project_slug: 'default', new_name: 'nested',
  });
  await click('btn:refresh-components');
  await select(nested);
  await click('btn:inspect-lineage');
  assert.equal(await key('lineage:node:id:1').innerText(), fork.release_id);
  assert.equal(await key('lineage:node:id:2').count(), 0);
  await click('btn:jump-parent');
  assert.equal(await key('lineage:node:id:1').innerText(), original.release_id);
  await click('btn:back');
  const legacy = async route => {
    const reply = await (await route.fetch()).json();
    const row = reply.component ?? reply.components.find(c => c.release_id === fork.release_id);
    delete row.forked_from_release_id;
    await route.fulfill({ json: reply });
  };
  await page.route('**/api/v1/components?*', legacy, { times: 1 });
  await click('btn:refresh-components');
  assert.equal(await key('comp-detail:id').count(), 0);
  await select(fork);
  await page.route(`**/api/v1/components/${fork.digest}?*`, legacy, { times: 1 });
  await click('btn:inspect-lineage');
  assert.match(await key('lineage:limit').innerText(), /digest alone/);
  assert.equal(await key('lineage:node:id:1').count(), 0);
  await click('btn:back');

  // Use a literal JSON number, not a rounded JavaScript Number. Exercise the
  // full grant count and label length with three-byte UTF-8 characters.
  const caps = Array.from({ length: 16 }, (_, i) => '界'.repeat(126) + String(i).padStart(2, '0'));
  const { component: numeric } = await api('components', owner.token, `{
    "org_slug":"local", "project_slug":"default", "name":"numeric", "version":"1.0.0",
    "wit_world":"demo:notes/world", "wasm_base64":"${echo.toString('base64')}",
    "requested_capabilities":${JSON.stringify(caps)}, "provenance":{"counter":9007199254740993}
  }`);
  await click('btn:refresh-components');
  await select(numeric);
  await click('btn:review');
  assert.deepEqual(await page.locator('[data-loop-key^="grant:name:"]').allTextContents(), caps);
  assert.equal(await page.getByRole('checkbox').count(), caps.length);
  await page.getByRole('checkbox', { name: `Approve ${caps[15]}`, exact: true }).click();
  await settled();
  await page.setViewportSize({ width: 390, height: 844 });
  await screenshot('multibyte-grants');
  await page.setViewportSize({ width: 1280, height: 940 });
  await click('btn:back');
  await preview(numeric, [caps[15]], 'denied');

  // A read-only bearer cannot export. The destination operator secret never
  // enters Chrome, nor does the dashboard receive any restore authority.
  await click('tabs:btn:export');
  await click('btn:export-bundle');
  assert.match(await key('banner:error').innerText(), /Access denied/);
  assert.equal(await key('btn:download-bundle').count(), 0);
  const exporter = await api('tokens', owner.token, { label: 'backup', scopes: ['read', 'export'] });
  await bearer.fill(exporter.token);
  await click('btn:connect');
  await click('tabs:btn:export');
  async function download(button) {
    const [file] = await Promise.all([page.waitForEvent('download'), click(button)]);
    assert.equal(file.suggestedFilename(), 'loop-cloud-local-bundle.json');
    return readFile(await file.path());
  }
  const [response, bytes] = await Promise.all([
    page.waitForResponse(r => r.url() === `${url}/api/v1/export`), download('btn:export-bundle'),
  ]);
  assert.equal(response.status(), 200);
  assert(bytes.equals(await response.body()), 'Chrome download changed the export response');
  assert(bytes.equals(await download('btn:download-bundle')), 'Repeat download changed the snapshot');
  assert(bytes.includes('"counter":9007199254740993'), 'Missing exact numeric provenance');
  const metadata = await response.json();
  assert((await key('export:checksum').innerText()).includes(metadata.bundle_sha256));
  assert((await key('export:meta').innerText()).includes(`Components: ${metadata.components.length}`));

  const operator = randomUUID();
  const destination = await serve('destination', { LOOP_CLOUD_ADMIN_TOKEN: operator });
  const restore = await fetch(`${destination}/api/v1/import`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/json', 'x-loop-admin-token': operator },
    body: Buffer.concat([Buffer.from('{"bundle":'), bytes, Buffer.from(',"issue_admin_token":true}')]),
  });
  assert.equal(restore.status, 200, 'Fresh restore rejected the dashboard download');
  const receipt = await restore.json();
  assert.equal(receipt.imported_org, 'local');
  assert.equal(receipt.imported_components, metadata.components.length);
  assert.equal(receipt.imported_events, metadata.truth_events.length);
  assert(receipt.token);
  const restored = await fetch(`${destination}/api/v1/components/${numeric.digest}?release_id=${numeric.release_id}`, {
    headers: { authorization: `Bearer ${receipt.token}` }, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  assert.equal(restored.status, 200);
  const detailText = await restored.text();
  assert.equal(JSON.parse(detailText).component.release_id, numeric.release_id);
  assert(detailText.includes('"counter":9007199254740993'), 'Restore changed the provenance number');
  await checkRecording();
  await page.reload();
  await settled();
  assert(!await bearer.inputValue(), 'Reload retained a credential');
  assert.equal(await page.evaluate(() => localStorage.getItem('loop.cloud.dashboard.v1')), null);
  assert.equal(await page.getByRole('row').count(), 0);
  await key('input:org').fill('temporary');
  await click('btn:bootstrap-org');
  assert.equal(await bearer.getAttribute('type'), 'password');
  await click('btn:reveal');
  assert.equal(await bearer.getAttribute('type'), 'text');
  const created = await api('orgs', await bearer.inputValue());
  assert.equal(created.org.slug, 'temporary');
  await click('btn:reveal');
  assert.equal(await bearer.getAttribute('type'), 'password');
  await checkRecording();
  await page.reload();
  await settled();
  assert(!await bearer.inputValue(), 'Reload retained a credential');
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({
    chrome: browser.version(), name, digest: original.digest, original: original.release_id,
    fork: fork.release_id, sibling: sibling.release_id, previews, errors,
    export: { bytes: bytes.length, checksum: metadata.bundle_sha256, restored: receipt.imported_components, numeric: numeric.release_id },
  }));
} finally {
  try { await browser?.close(); } finally {
    for (const server of servers) {
      if (server.exitCode === null && server.signalCode === null && server.pid) {
        const stopped = once(server, 'close');
        server.kill();
        await stopped;
      }
    }
    assert(dirname(root) === parent && basename(root).startsWith('loop-dashboard-'));
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
