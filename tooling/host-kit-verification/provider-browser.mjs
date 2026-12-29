/** The controller runs in Node, separate from the packed app and CLI evaluator. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const output = process.argv[2], root = join(output, 'browser'), cli = join(output, 'loop.exe');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const { planId } = read(join(output, 'browser-plan.json'));
const live = new Set();
const receipt = { planId, observations: [], joined: [], errors: [], passed: false };
const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE, headless: true });
receipt.chrome = browser.version();

function launch(id, profile) {
  const args = profile
    ? ['run', root, '--config', 'loop.config.ts', '--target', 'web', '--trust-local-config', '--json', '--instance', id, '--profile', profile]
    : ['restart', id, '--root', root, '--target', 'web', '--trust-local-config', '--json'];
  const run = command(args);
  live.add(run);
  const dir = join(root, '.loop/instances/web', id);
  return Object.assign(run, { id, dir, lock: join(dir, 'active.lock'),
    lease: profile && join(root, '.loop/profiles', profile + '.lock') });
}

function command(args) {
  const child = spawn(cli, args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { log = (log + data).slice(-65536); });
  child.on('error', error => { log += String(error); });
  const done = new Promise(resolve => child.on('close', resolve));
  return { child, done, log: () => log };
}

async function joinCommand(run, expected = 0) {
  const code = await Promise.race([run.done, delay(30000, 'timeout', { ref: false })]);
  if (code === 'timeout') {
    run.child.kill();
    await run.done;
    throw Error('CLI timeout: ' + run.log());
  }
  if (expected === 0) assert.equal(code, 0, run.log());
  else assert(Number.isInteger(code) && code > 0 && run.log().includes(expected), run.log());
}

function record(run) {
  const row = read(run.file);
  assert.equal(row.epoch, run.epoch);
  assert.equal(row.targetId, 'web');
  assert.equal(row.instanceId, run.id);
  if (run.mismatch) assert.notEqual(row.planId, planId);
  else assert.equal(row.planId, planId);
  return row;
}

async function greeting(run, number) {
  await run.page.getByText('Hello from Loop: ' + number, { exact: true }).waitFor();
  assert.equal(run.child.exitCode, null);
  assert.equal(record(run).state, 'active');
  assert.equal(readFileSync(run.lock, 'utf8'), run.epoch);
  if (run.lease) assert.deepEqual(read(run.lease), { instance: run.id, epoch: run.epoch });
  assert.deepEqual(await run.page.evaluate(() => performance.getEntriesByType('mark').map(m => m.name)
    .filter(name => name.startsWith('provider-'))), ['provider-active']);
  receipt.observations.push({ id: run.id, epoch: run.epoch, width: run.page.viewportSize().width, number });
}

async function start(id, width, profile, mismatch = false) {
  const run = launch(id, profile);
  run.mismatch = mismatch;
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    assert.equal(run.child.exitCode, null, run.log());
    if (existsSync(run.lock)) {
      const epoch = readFileSync(run.lock, 'utf8');
      if (epoch) {
        assert.match(epoch, /^[a-z0-9][a-z0-9-]{0,127}$/);
        run.epoch = epoch;
        run.file = join(run.dir, epoch, 'launch.json');
        if (existsSync(run.file) && record(run).state === 'awaiting-browser') break;
      }
    }
    await delay(100);
  }
  assert(run.file && record(run).state === 'awaiting-browser', 'Browser startup timed out: ' + run.log());
  const endpoint = new URL(record(run).endpoint);
  assert.equal(endpoint.protocol, 'http:');
  assert.equal(endpoint.hostname, '127.0.0.1');
  const page = run.page = await browser.newPage({ viewport: { width, height: 780 } });
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => receipt.errors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') receipt.errors.push(message.text()); });
  await page.goto(endpoint.href);
  if (mismatch) return run;
  await page.getByText('Browser active', { exact: true }).waitFor();
  run.button = page.getByRole('button', { name: 'Next greeting', exact: true });
  await run.button.waitFor();
  await greeting(run, 1);
  return run;
}

async function stop(run) {
  if (run.child.exitCode === null) {
    await joinCommand(command(['stop', run.id, '--root', root, '--target', 'web', '--json']));
  }
  await joinCommand(run);
  live.delete(run);
  assert.equal(record(run).state, 'stopped');
  assert(!existsSync(run.lock) && !(run.lease && existsSync(run.lease)));
  assert.equal(await run.page.locator('#app').textContent(), '');
  await checkCleanup(run, 'disposed');
}

async function checkCleanup(run, route) {
  // Resource start time precedes the response. Checking only after CLI exit could hide an early ack.
  const events = await run.page.evaluate(() => performance.getEntries()
    .filter(e => (e.entryType === 'mark' && e.name.startsWith('provider-')) ||
      (e.entryType === 'resource' && ['/__loop/ready', '/__loop/disposed', '/__loop/failed'].includes(new URL(e.name).pathname)))
    .map(e => ({ name: e.entryType === 'mark' ? e.name : new URL(e.name).pathname.split('/').pop(), time: e.startTime })));
  const ready = route === 'disposed' ? ['ready'] : [];
  assert.deepEqual(events.map(e => e.name), ['provider-active', ...ready, 'provider-disposing', 'provider-disposed', route]);
  const trace = { id: run.id, epoch: run.epoch, events };
  if (run.mismatch) receipt.rejected = trace;
  else receipt.joined.push(trace);
  await run.page.close();
}

async function denyWrongService() {
  const provider = join(root, 'src/status-provider.ts');
  const valid = readFileSync(provider, 'utf8');
  const invalid = valid.replace("serviceId: 'main'", "serviceId: 'other'");
  assert.notEqual(valid, invalid);
  try {
    writeFileSync(provider, invalid);
    const run = await start('wrong-service', 390, 'wrong-service', true);
    const reason = 'Runtime registration receipt mismatch: status/status/provider';
    await run.page.getByRole('status').filter({ hasText: reason }).waitFor();
    await joinCommand(run, reason);
    live.delete(run);
    const failed = record(run);
    assert.equal(failed.state, 'failed');
    // Rejected bootstrap returns no runtime to acknowledge. Provider cleanup alone cannot release this claim.
    assert.equal(failed.failure, 'Error: ' + reason + '; Cleanup incomplete [Browser disposal acknowledgement deadline; cleanup incomplete]');
    assert.equal(readFileSync(run.lock, 'utf8'), run.epoch);
    assert.deepEqual(read(run.lease), { instance: run.id, epoch: run.epoch });
    assert.equal(await run.page.locator('#app').textContent(), '');
    await checkCleanup(run, 'failed');
    receipt.mismatch = failed.failure;
  } finally {
    writeFileSync(provider, valid);
  }
}

try {
  await denyWrongService();
  const a = await start('kit-a', 390, 'web-a');
  const b = await start('kit-b', 1440, 'web-b');
  assert.notEqual(a.epoch, b.epoch);
  assert.notEqual(a.page.url(), b.page.url());
  await a.button.focus();
  await a.page.keyboard.press('Enter');
  await greeting(a, 2);
  await greeting(b, 1);
  const contender = launch('kit-c', 'web-a');
  await joinCommand(contender, 'E_PROFILE_BUSY');
  live.delete(contender);
  assert(!existsSync(contender.lock));
  receipt.denial = 'E_PROFILE_BUSY';
  await greeting(a, 2);
  await stop(a);
  await b.button.click();
  await greeting(b, 2);
  const restarted = await start('kit-a', 390);
  assert.notEqual(restarted.epoch, a.epoch);
  await greeting(b, 2);
  await stop(restarted);
  await stop(b);
  assert.deepEqual(receipt.errors, []);
  assert.equal(live.size, 0);
  receipt.passed = true;
} catch (error) {
  receipt.errors.push(String(error));
  throw error;
} finally {
  for (const run of live) {
    try { await stop(run); }
    catch (error) {
      receipt.errors.push(String(error));
      if (run.child.exitCode === null) run.child.kill();
      await run.done;
    }
  }
  await browser.close();
  writeFileSync(join(output, 'browser-result.json'), JSON.stringify(receipt, null, 2) + '\n');
}
console.log(JSON.stringify(receipt));
