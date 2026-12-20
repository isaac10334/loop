/** Private trial driver. Supply a disposable workbench URL on stdin, never argv.
 * Start worker 1 paused after its first upload. On 'detached' kill that worker
 * and start a second one. No retry or resubmission is permitted in this driver. */
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { text } from 'node:stream/consumers';
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const url=(await text(process.stdin)).trim();
if(!/^http:\/\/127\.0\.0\.1:\d+\/#\w{64}$/.test(url)) throw Error('Private workbench URL required');
const out=process.argv[2];
const browser=await chromium.launch({channel:'chrome',chromiumSandbox:true});
const errors=[];
let posts=0;
async function visit() {
  const page=await browser.newPage({viewport:{width:1440,height:960}});
  page.on('pageerror',e=>errors.push(e.name));
  page.on('request',request=>{if(request.method()==='POST'&&request.postDataJSON()?.action==='submit') posts++;});
  await page.goto(url);
  await page.locator('[data-page=cloud]').click();
  const panel=page.locator('.wb-cloud');
  const editor=panel.locator('textarea');
  await page.waitForFunction(()=>document.querySelector('.wb-cloud textarea')?.value.includes('(component'));
  const command=label=>panel.getByRole('button',{name:label,exact:true});
  return {page,panel,editor,command};
}
try {
  const first=await visit();
  const {editor,panel,command}=first;
  const marker='      i32.const 0 local.get 0 i32.store';
  const edited=(await editor.inputValue()).replace(marker,'      local.get 1 if local.get 0 local.get 0 i32.load8_u i32.const 1 i32.add i32.store8 end\n'+marker);
  const typo=edited.replace('i32.add ','i32.ad ');
  await editor.fill(typo);
  await command('Submit snapshot').click();
  await panel.locator('.diagnostic').filter({hasText:'line 7, column 70'}).waitFor();
  await command('Go to error').click();
  await first.page.waitForFunction(()=>document.activeElement===document.querySelector('.wb-cloud textarea'));
  assert.equal(await editor.evaluate(e=>e.selectionStart),typo.indexOf('i32.ad '));
  await first.page.screenshot({path:join(out,'diagnostic.png')});
  await editor.fill(edited);
  await command('Submit snapshot').click();
  await panel.locator('.status').filter({hasText:'uploaded'}).waitFor();
  const id=await panel.locator('select[aria-label="Build history"]').inputValue();
  assert.match(id,/^[a-f0-9]{32}$/);
  await first.page.screenshot({path:join(out,'quarantined.png')});
  await first.page.context().close();
  console.log('detached');
  const second=await visit();
  const view=second.panel;
  await view.locator('.status').filter({hasText:id}).waitFor();
  assert.equal(await view.locator('select[aria-label="Build history"]').inputValue(),id);
  await view.locator('.status').filter({hasText:'succeeded'}).waitFor({timeout:55000});
  await second.command('Refresh').click();
  await view.locator('.events').filter({hasText:'expired'}).waitFor();
  const events=await view.locator('.events').textContent();
  assert.match(events,/uploaded.*attempt 1[\s\S]*expired[\s\S]*claimed.*attempt 2[\s\S]*succeeded/);
  await second.command('Open').click();
  await view.locator('.output').filter({hasText:'[66, 66]'}).or(view.locator('.issue:not(:empty)')).first().waitFor();
  const output=await view.locator('.output').textContent();
  assert.match(output,/AB → \[66, 66\] "BB"/);
  await second.page.screenshot({path:join(out,'recovered.png')});
  await second.command('Revoke').click();
  await view.locator('.output').filter({hasText:'Open runs'}).waitFor();
  assert.equal(posts,2); // one typo and one correction, including across both clients
  assert.deepEqual(errors,[]);
  await writeFile(join(out,'browser.json'),JSON.stringify({id,events,output,posts,errors,revoked:true,version:browser.version()},null,2));
} finally {await browser.close();}
