/** Browser acceptance for the persistent docs shell; uses the same existing Playwright install as browser-check.mjs. */
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
if(!process.env.PLAYWRIGHT_MODULE)throw Error('Set PLAYWRIGHT_MODULE to an existing Playwright ESM module');
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
const root=resolve('target/docs-navigation-check/'+Date.now());await mkdir(root,{recursive:true});
process.env.TEMP=process.env.TMP=root;
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true});
const origin=(process.env.DOCS_ORIGIN??'http://127.0.0.1:3098').replace(/\/+$/, '');
const checks=[],errors=[];const assert=(ok,label)=>{if(!ok)throw Error(label);checks.push(label)};
async function openPage(context, path) {
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text() + ' ' + m.location().url); });
  page.on('response', r => { if (r.status() >= 400) errors.push(`${r.status()} ${r.url()}`); });
  await page.goto(`${origin}/docs/${path}.html`);
  return page;
}
try{
 const context=await browser.newContext({viewport:{width:1440,height:1000}});
 const page = await openPage(context, 'index');
 const { capabilityMatrix } = await (await page.request.get(origin+'/docs/support.json')).json();
 assert(capabilityMatrix.length >= 21, 'published matrix retains the core capability catalog');
 const matchesCatalog = async (entries, expected = capabilityMatrix) => {
   const ids = await entries.evaluateAll(nodes => nodes.map(n => n.dataset.capabilityId).sort());
   return JSON.stringify(ids) === JSON.stringify(expected.map(item => item.id).sort());
 };
 const quickstart = page.locator('.sidebar').getByRole('link', {name:/quickstart/i});
 const palette = () => page.evaluate(() => ({ theme: document.documentElement.dataset.theme, background: getComputedStyle(document.body).backgroundColor }));
 await page.evaluate(()=>{window.__docsSession={header:document.querySelector('.topbar'),sidebar:document.querySelector('.sidebar')};});
 const shell=()=>page.evaluate(()=>!!window.__docsSession&&window.__docsSession.header===document.querySelector('.topbar')&&window.__docsSession.sidebar===document.querySelector('.sidebar'));
 const light = await palette();
 assert(light.theme === 'light', 'docs default to the light theme');
 await quickstart.click();await page.waitForURL(origin+'/docs/quickstart.html');
 assert(await shell(),'docs page navigation preserves header, sidebar and JavaScript context');
 assert(await page.locator('article h1').evaluate(e=>e===document.activeElement),'new document heading receives keyboard focus');
 await page.evaluate(()=>window.scrollTo(0,500));
 await page.locator('.sidebar').getByRole('link',{name:'Capabilities and providers',exact:true}).click();await page.waitForURL('**/docs/guides/providers.html');
 assert(await shell(),'nested route remains in the persistent shell');
 assert((await page.locator('link[rel=canonical]').getAttribute('href')).endsWith('/docs/guides/providers.html') &&
   (await page.locator('link[rel=alternate][type="text/markdown"]').getAttribute('href')).endsWith('/docs/_source/guides--providers.md'), 'canonical and Markdown metadata track persistent navigation');
 assert(await page.locator('link[rel=icon]').getAttribute('href')===origin+'/favicon.svg','persistent favicon stays rooted across nested routes');
 assert((await page.locator('.page-meta>a').getAttribute('href')).endsWith('/docs/_source/guides--providers.md'),'source links resolve at the new document depth');
 await page.goBack();await page.waitForURL('**/docs/quickstart.html');
 await page.waitForFunction(()=>document.body.dataset.docPage==='quickstart');
 assert(await shell()&&await page.evaluate(()=>Math.abs(scrollY-500)<5),'Back restores content and scroll without a document reload');
 await page.goForward();await page.waitForURL('**/docs/guides/providers.html');await page.waitForFunction(()=>document.body.dataset.docPage==='guides/providers');
 assert(await shell(),'Forward restores nested content without reload');
 await page.locator('.sidebar').getByRole('link',{name:'Concepts',exact:true}).click();await page.waitForURL('**/docs/concepts.html');
 await page.locator('.toc').getByRole('link',{name:'Resources, scopes and disposal',exact:true}).click();
 assert(new URL(page.url()).hash==='#resources-scopes-and-disposal','TOC hash links work after a content swap');
 await page.locator('.search-trigger').click();await page.getByRole('searchbox').fill('Capability support');await page.locator('.search-results a').first().click();
 await page.waitForURL('**/docs/reference/support.html');
 assert(await shell()&&await page.locator('.search-dialog').evaluate(d=>!d.open),'search navigates from a nested route and closes its dialog');
 const explorer=page.locator('#docs-capabilities');
 assert(await matchesCatalog(explorer.locator('[data-capability-entry]:visible')),'full explorer mounts after client-side navigation');
 await explorer.getByRole('button',{name:'Rust desktop',exact:true}).click();
 await explorer.locator('[data-capability-status]').selectOption('proposed');
 const expected=capabilityMatrix.filter(x=>x.hosts['rust-desktop'].status==='proposed');
 assert(await matchesCatalog(explorer.locator('[data-capability-entry]:visible'), expected),'status filter follows the selected host catalog');
 await explorer.locator('[data-capability-search]').fill('this matches nothing');
 assert(await explorer.locator('[data-capability-empty]').isVisible(),'empty filter results have a visible explanation');
 await explorer.getByRole('button',{name:'Clear filters',exact:true}).click();
 assert(await matchesCatalog(explorer.locator('[data-capability-entry]:visible')),'clear filters restores the catalog');
 await explorer.locator('[data-capability-search]').fill('GPU resource ownership');
 await explorer.locator('[data-capability-status]').selectOption('all');
 await explorer.getByRole('button',{name:'Browser',exact:true}).click();
 const gpu=explorer.locator('[data-capability-id=gpu-resources]');
 await gpu.locator('summary').click();
 assert((await gpu.textContent()).includes('experimental')||(await gpu.textContent()).includes('Experimental'),'GPU helper remains explicitly experimental');
 assert((await gpu.locator('details').textContent()).includes('packages/host-browser/src/gpu.ts'),'evidence stays inspectable in the interactive view');
 await page.screenshot({path:root+'/support-desktop.png',fullPage:true});
 await explorer.getByRole('button',{name:'Clear filters',exact:true}).click();
 await page.locator('.theme-toggle').click();
 const dark = await palette();
 assert(dark.theme === 'dark' && dark.background !== light.background, 'docs theme changes the rendered palette within the persistent shell');
 await page.screenshot({path:root+'/support-dark.png',fullPage:true});
 await quickstart.click();await page.waitForURL(origin+'/docs/quickstart.html');
 assert((await palette()).background === dark.background && await shell(), 'theme survives page swaps');
 await page.locator('.theme-toggle').click();
 await page.screenshot({path:root+'/quickstart-desktop.png',fullPage:true});
 await page.setViewportSize({width:390,height:844});await page.locator('.menu-toggle').click();
 await page.locator('.sidebar').getByRole('link',{name:'Capability support',exact:true}).click();await page.waitForURL('**/docs/reference/support.html');
 assert(await page.locator('.menu-toggle').getAttribute('aria-expanded')==='false','mobile navigation closes its menu after commit');
 assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'interactive support page has no mobile page overflow');
 await page.screenshot({path:root+'/support-mobile.png',fullPage:true});
 await page.screenshot({path:root+'/support-mobile-top.png'});
 // Latest-request-wins: delay an otherwise untouched target, then choose another page.
 await page.setViewportSize({width:1440,height:1000});
 const late = origin + '/docs/reference/ui.html';
 const { promise: hold, resolve: release } = Promise.withResolvers();
 await page.route(late, async route => {
   if (route.request().resourceType() === 'fetch') await hold;
   await route.continue();
 });
 try {
   await Promise.all([
     page.waitForRequest(request => request.url() === late && request.resourceType() === 'fetch'),
     page.locator('.sidebar').getByRole('link',{name:'Semantic UI',exact:true}).click(),
   ]);
   await page.locator('.sidebar').getByRole('link',{name:'Languages and compatibility',exact:true}).click();
   await page.waitForURL(origin + '/docs/reference/compatibility.html');
   const response = page.waitForResponse(late);
   release();
   await (await response).finished();
   await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
   assert(await page.locator('body').getAttribute('data-doc-page')==='reference/compatibility'&&await shell(),'late fetch cannot overwrite a newer navigation');
 } finally {
   release();
   await page.unroute(late);
 }
 // Non-HTML fetches fall back to the same ordinary document route.
 const fallback=await openPage(context,'index');await fallback.evaluate(()=>window.__sentinel=true);
 await fallback.route('**/docs/examples.html',route=>route.request().resourceType()==='fetch'?route.fulfill({contentType:'application/json',body:'{}'}):route.continue());
 await fallback.locator('.sidebar').getByRole('link',{name:'Runnable examples',exact:true}).click();await fallback.waitForURL('**/docs/examples.html');
 assert(await fallback.evaluate(()=>!window.__sentinel),'failed enhancement falls back to ordinary navigation');await fallback.close();
 const staticContext=await browser.newContext({javaScriptEnabled:false});
 const staticPage=await openPage(staticContext,'reference/support');
 assert(await matchesCatalog(staticPage.locator('[data-capability-entry]:visible')) && await staticPage.locator('[data-capability-controls]').isHidden(),'no-JavaScript support retains all entries and hides inert filters');
 await staticPage.locator('.sidebar').getByRole('link',{name:'Concepts',exact:true}).click();
 await staticPage.waitForURL(origin+'/docs/concepts.html');
 assert(await staticPage.locator('article #resources-scopes-and-disposal').isVisible(),'ordinary docs links work without JavaScript');
 await staticContext.close();
 assert(errors.length===0,'no docs browser console or page errors');
 await writeFile(root+'/receipt.json',JSON.stringify({checks,errors},null,2));console.log(JSON.stringify({checks,errors,artifacts:root},null,2));await context.close();
}catch(error){await writeFile(root+'/receipt.json',JSON.stringify({checks,errors,failure:String(error)},null,2));throw error}finally{await browser.close()}
