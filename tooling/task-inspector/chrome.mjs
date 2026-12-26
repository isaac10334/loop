import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [url, work, panel] = process.argv.slice(2);
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
const browser = await chromium.launch({channel:'chrome'});
try { await run(); } finally { await browser.close(); }

async function run() {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') console.error(message.text()); });
  await page.goto(url);
  if (work === '--report') {
    await page.getByRole('button', {name:panel, exact:true}).click();
    await page.waitForFunction(name => document.querySelector('#meta').textContent.includes(`· ${name} · generation 2`)
      || document.querySelector('#error').textContent, panel, {timeout:8000});
    assert.equal(await page.locator('#error').textContent(), '');
    assert.equal(page.workers().length, 1);
    const output = await page.locator('#line').textContent();
    const stopped = page.workers()[0].waitForEvent('close', {timeout:5000});
    await page.getByRole('button', {name:'host', exact:true}).click();
    await stopped;
    assert.deepEqual(errors, []);
    console.log(JSON.stringify(output));
    return;
  }
  const native = JSON.parse(await readFile(join(work, 'native.json'), 'utf8'));
  const lines = [];
  const read = async i => {
    await page.waitForFunction(line => document.querySelector('#line').textContent === line, native.lines[i], {timeout:8000});
    lines.push(await page.locator('#line').innerText());
  };
  const click = name => page.getByRole('button',{name,exact:true}).click();
  await read(0);
  const sibling = await page.locator('#catalog').elementHandle();
  const stale = await page.getByRole('button',{name:'requests', exact:true}).elementHandle();
  await click('ready'); await read(1);
  await stale.evaluate(el => el.click());
  await page.waitForFunction(() => document.querySelector('#error').textContent.includes('E_PANEL_STALE'));
  await click('Refresh');
  await page.waitForFunction(() => !document.querySelector('#error').textContent);
  for (const name of ['wrong','stuck']) {
    await click(name);
    await page.waitForFunction(() => document.querySelector('#error').textContent, null, {timeout:8000});
    assert.match(await page.locator('#error').innerText(), name === 'wrong' ? /E_PANEL_WORLD/ : /timeout|deadline/i);
    await click('Refresh');
    await page.waitForFunction(() => !document.querySelector('#error').textContent);
    assert.equal(await page.locator('#line').innerText(),lines[1]);
  }
  async function replace(button) {
    const victims = page.workers();
    const stopped = victims.map(worker => worker.waitForEvent('close', {timeout:5000}));
    await click(button);
    await Promise.all(stopped);
  }
  await replace('requests'); await read(2);
  await replace('Rollback'); await read(3);
  assert.equal(await sibling.evaluate(el => el === document.querySelector('#catalog')), true);
  assert.equal(page.workers().length,1);
  for (const name of ['excess','recursive','ungranted','wider']) {
    await click(name);
    await page.waitForFunction(() => document.querySelector('#error').textContent, null, {timeout:8000});
    assert.match(await page.locator('#error').innerText(), /E_PANEL_GRANTS|E_PANEL_WORLD/);
    await click('Refresh');
    await page.waitForFunction(() => !document.querySelector('#error').textContent);
  }
  await replace('review'); await read(4);
  assert.equal(page.workers().length, 3);
  await page.screenshot({path:join(work,'inspector.png')});
  const inFlight = name => page.waitForFunction(key => document.querySelector('#meta').dataset.pending === key, name, {timeout:5000});
  await click('cancel');
  await inFlight('cancel/stuck');
  await click('Cancel staging');
  await page.waitForFunction(() => document.querySelector('#error').textContent.includes('E_PANEL_CANCELLED'));
  assert.equal(await page.locator('#line').innerText(), lines[4]);
  await replace('pending'); await read(5);
  await click('Refresh');
  await inFlight('pending/once');
  await replace('host');
  await page.waitForFunction(() => document.querySelector('#meta').textContent.includes('generation 7'));
  assert.equal(await sibling.evaluate(el => el === document.querySelector('#catalog')),true);
  const events = await page.locator('#events').textContent();
  for (const event of native.events.filter(e => !e.startsWith('refused'))) assert(events.includes(event),event);
  assert.equal(page.workers().length,0);
  assert.deepEqual(errors,[]);
  const receipt = {chrome:browser.version(),lines,events,workers:page.workers().length};
  await writeFile(join(work,'chrome.json'),JSON.stringify(receipt,null,2));
  console.log(receipt);
}
