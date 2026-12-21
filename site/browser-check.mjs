/** Headless acceptance; uses an existing Playwright install and an isolated browser profile. */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
if (!process.env.PLAYWRIGHT_MODULE) throw Error('Set PLAYWRIGHT_MODULE to an existing Playwright ESM module');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
const root = resolve('target/docs-browser-check/' + Date.now());
await mkdir(root + '/temp', { recursive: true });
process.env.TEMP = root + '/temp'; process.env.TMP = root + '/temp';
const origin = (process.env.DOCS_ORIGIN ?? 'http://127.0.0.1:3098').replace(/\/+$/, '');
const receipt = { origin, checkedAt: new Date().toISOString(), contentSha256: null, checks: [], consoleErrors: [], pageErrors: [], failedRequests: [] };
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--disable-background-networking'] });
const assert = (condition, message) => { if (!condition) throw Error(message); receipt.checks.push(message); };
const story = '/blog/loop-kit-0-2-0/';
const fits = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const theme = page => page.locator('html').getAttribute('data-theme');
const focused = locator => locator.evaluate(el => el === document.activeElement);
const capture = (page, name) => page.screenshot({ path: `${root}/${name}.png`, fullPage: true });

async function openPage(options) {
  const page = await browser.newPage(options);
  page.on('console', message => { if (message.type() === 'error') receipt.consoleErrors.push(`${message.text()} ${message.location().url}`); });
  page.on('pageerror', error => receipt.pageErrors.push(String(error)));
  page.on('requestfailed', request => {
    const reason = request.failure()?.errorText;
    // An old hash can redirect while the landing page is still loading. Record
    // cancelled transfers separately; never ignore network or HTTP failures.
    if (reason === 'net::ERR_ABORTED' && request.frame().url().includes('?ignore=discard#') && !request.isNavigationRequest()) {
      (receipt.bookmarkCancellations ??= []).push(request.url());
    } else receipt.failedRequests.push(`${reason} ${request.url()} (on ${page.url()})`);
  });
  page.on('response', response => { if (response.status() >= 400) receipt.failedRequests.push(`${response.status()} ${response.url()}`); });
  return page;
}

async function landing(page) {
  await page.goto(origin + '/');
  const press = page.locator('[data-press]');
  const intro = page.locator('.intro-copy');
  const summary = await intro.innerText();
  assert(['Rust','TypeScript','WebAssembly Components'].every(term => summary.includes(term)) &&
    await intro.locator('a[href="docs/quickstart.html"]').isVisible() && await intro.locator('a[href="#browser-app"]').isVisible(),
    'first section names the languages, Component model, quickstart and live example');
  await press.getByRole('button', { name: /print proof/i }).waitFor();
  assert(await press.getByRole('button', { name: /swap/i }).isEnabled() &&
    await press.locator('.pass-plane canvas').isVisible() && !await press.locator('[data-table]').count(), 'home offers a live print and swap without advanced tools');
  assert(await theme(page) === 'light', 'landing defaults to light');
  await page.keyboard.press('Tab');
  assert(await focused(page.getByRole('link', { name: 'Skip to content' })), 'first keyboard focus is skip link');
  await page.keyboard.press('Enter');
  assert(await focused(page.locator('main')), 'skip link moves focus to main content');
  await page.evaluate(() => { document.activeElement.blur(); window.scrollTo({ top: 0, behavior: 'instant' }); });
  assert(await page.getByRole('link', { name: 'Loop home' }).locator('svg').evaluate(svg => {
    const b = svg.querySelector('path').getBBox(), v = svg.viewBox.baseVal;
    return b.x - 2 >= v.x && b.y - 2 >= v.y && b.x + b.width + 2 <= v.x + v.width && b.y + b.height + 2 <= v.y + v.height;
  }), 'infinity stroke has viewport clearance on every edge');
  await page.evaluate(() => document.fonts.ready);
  assert(await page.evaluate(() => ['Loop Sans', 'Loop Display'].every(name => [...document.fonts].some(font => font.family === name && font.status === 'loaded'))), 'self-hosted variable font pairing loaded');

  const section = page.locator('#install');
  const installer = 'https://isaac10334.github.io/loop/install.ps1';
  const command = `powershell -c "irm ${installer} | iex"`;
  assert(await section.locator('pre code').textContent() === command && /new terminal.*loop doctor/.test(await section.innerText()), 'single command from an empty folder; doctor in a new terminal');
  assert(await section.getByRole('link', { name: 'Review installer' }).getAttribute('href') === installer && (await page.request.get(origin + '/install.ps1')).ok(), 'review links to the exact public payload; preview also ships it');
  await page.context().grantPermissions(['clipboard-read','clipboard-write']);
  await section.locator('button').click();
  await section.getByRole('button', { name: 'Copied' }).waitFor();
  assert(await page.evaluate(() => navigator.clipboard.readText()) === command, 'clipboard contains exactly the published PowerShell line');
  await page.context().clearPermissions();
  await page.context().grantPermissions([]);
  await section.locator('button').click();
  await section.getByRole('button', { name: /copy manually/i }).waitFor();
  assert(await page.evaluate(() => getSelection().toString()) === command, 'denied clipboard selects just the command');
  await page.reload({ waitUntil:'networkidle' });
  await page.evaluate(() => scrollTo(0,0));
  for (const mode of ['light', 'dark']) {
    if (mode === 'dark') await page.getByRole('button', { name: 'Switch to dark theme' }).click();
    await page.locator(`html[data-theme=${mode}]`).waitFor();
    assert(await section.locator('pre code').evaluate(el => {
      const luminance = rgb => rgb.match(/\d+/g).slice(0,3).map(Number).reduce((l,n,i) => {
        const s=n/255;
        return l+[.2126,.7152,.0722][i]*(s<=.04045?s/12.92:((s+.055)/1.055)**2.4);
      },0);
      let bg=el;
      while (getComputedStyle(bg).backgroundColor==='rgba(0, 0, 0, 0)') bg=bg.parentElement;
      const a=luminance(getComputedStyle(el).color), b=luminance(getComputedStyle(bg).backgroundColor);
      return (Math.max(a,b)+.05)/(Math.min(a,b)+.05) >= 4.5;
    }), `${mode} installer contrast meets 4.5:1 against actual backing layer`);
    await capture(page, `home-${mode}`);
    await section.screenshot({ path: `${root}/cli-${mode}.png` });
  }
  await intro.locator('a[href="#browser-app"]').click();
  const relay = page.locator('#browser-app');
  for (const key of ['grant','revoke','replay']) await relay.locator(`[data-loop-key=${key}]`).click();
  await relay.locator('[data-loop-key=status]').filter({ hasText:/12 deliveries denied.*6 readings/ }).waitFor();
  assert(await fits(page), 'revocation blocks replay to South without shifting the page sideways');
  await page.locator('a[href$="#run-a-headless-service"]').click();
  await page.waitForURL(origin + '/docs/quickstart.html#run-a-headless-service');
  assert(await page.locator('article #run-a-headless-service').isVisible(), 'service link resolves to a visible heading');
  const guide = await page.locator('article').innerText();
  assert(guide.includes('loop run ticker --config loop.config.ts --target service --instance service-local --trust-local-config') &&
    guide.includes('loop stop service-local --root ticker --target service') && guide.includes('E_CONFIG_TRUST'), 'service guide covers trust, launch and matching shutdown');
  await page.goto(origin + '/', { waitUntil:'networkidle' });
  await page.reload({ waitUntil:'networkidle' });
  assert(await theme(page) === 'dark', 'theme persists after reload');
  await page.getByRole('button', { name: 'Switch to light theme' }).press('Enter');
  assert(await theme(page) === 'light', 'keyboard theme change is immediate');
}

async function releaseStory(page) {
  await page.locator('main a.release').click();
  await page.waitForURL(origin + '/blog/loop-kit-0-3-0/');
  assert(await page.locator('article').getByText(/public alpha is read-only/).isVisible(), 'release link opens the current alpha story');
  await page.locator('article a[href="../loop-kit-0-2-0/"]').first().click();
  await page.waitForURL(origin + story);
  const article = page.locator('article');
  assert(await article.getByRole('heading', { level: 1, name: 'Loop Kit 0.2.0' }).isVisible(), 'launch story opens from landing');
  await article.locator('[data-press-figure] canvas[role=img]').nth(1).waitFor();
  assert(await article.locator('[data-press-figure] canvas[role=img]:visible').count() === 2, 'story mounts both press proofs');
  const film = article.locator('[data-film]');
  await film.locator('summary').click();
  const slider = film.getByRole('slider', { name: 'Recorded tick' });
  for (const tick of [1, 2, 3]) {
    if (tick === 2) await slider.press('ArrowRight');
    if (tick === 3) await film.getByRole('button', { name: /show tick 3/i }).click();
    await film.locator(`[aria-pressed=true][aria-label$="tick ${tick}"]`).waitFor();
    const still = film.locator('[data-film-still]:visible');
    const proof = film.locator('[data-film-proof]:visible');
    const [, scene, digest] = await proof.locator('code').allTextContents();
    const pixel = await still.locator('img').evaluate(async image => {
      await image.decode();
      const context = document.createElement('canvas').getContext('2d');
      context.drawImage(image, -480, -270);
      return '#' + [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)].map(c => c.toString(16).padStart(2, '0')).join('').toUpperCase();
    });
    assert(Number(await slider.inputValue()) === tick && JSON.parse(scene).tick === tick &&
      createHash('sha256').update(scene).digest('hex') === digest &&
      pixel === (tick === 1 ? '#97C5A2' : '#FCD154') && (await proof.innerText()).includes(pixel) &&
      (await still.innerText()).includes(`Tick ${tick}`), `film frame ${tick} matches its center pixel and state digest`);
    if (tick === 2) assert(await focused(slider), 'recorded tick keeps keyboard focus');
  }
  const markdown = await page.request.get(await article.getByRole('link', { name: 'Markdown source' }).evaluate(a => a.href));
  assert(markdown.ok() && (await markdown.text()).includes('Scene SHA-256:'), 'article Markdown preserves film evidence');
}

async function example(page, id) {
  await page.goto(`${origin}/playground/?example=${id}`);
  assert(await page.locator(`[data-example="${id}"][aria-current=page]`).isVisible() && await page.locator(`#${id}`).isVisible(), `Playground selects ${id} by URL`);
}

async function studioExample(page) {
  await example(page, 'studio');
  const studio = page.locator('#loop-studio-root');
  await studio.getByRole('button', { name: 'Hot-swap Lattice', exact: true }).click();
  await studio.locator('[data-studio-provider="lattice-v2"]').waitFor();
  assert(await studio.locator('[data-studio-provider]').getAttribute('data-studio-provider') === 'lattice-v2', 'Studio hot-swaps live compute provider');
  await studio.getByRole('button', { name: 'Attenuate Read-Only', exact: true }).click();
  await studio.getByRole('button', { name: 'Save Checkpoint', exact: true }).click();
  assert((await studio.locator('[data-studio-denial]').getAttribute('data-studio-denial')).includes('E_CAPABILITY_DENIED: loop:storage/checkpoint'), 'Studio attenuated checkpoint fails closed');
  await studio.getByRole('button', { name: 'Revoke Compute', exact: true }).click();
  assert((await studio.locator('[data-studio-denial]').getAttribute('data-studio-denial')).includes('E_CAPABILITY_DENIED (scope revoked)'), 'Studio revoked compute fails closed without crashing host');
  await studio.getByRole('button', { name: 'Restore Grants', exact: true }).click();
  await studio.locator('[data-studio-status=running], [data-studio-status=paused]').waitFor();
  assert(await studio.locator('[data-studio-denial]').getAttribute('data-studio-denial') === 'none', 'Studio restores grants cleanly');
}

async function sourceDesk(page) {
  await page.goto(origin + '/marketplace/');
  const workbench = page.locator('#loop-workbench-root');
  await workbench.getByRole('button', { name: 'Notes editor' }).click();
  assert((await workbench.innerText()).includes('loop-notes-editor'), 'built-in Marketplace opens notes editor detail');
  await workbench.getByRole('button', { name: /fork/i }).click();
  assert((await workbench.locator('textarea').inputValue()).includes('loop-notes-editor'), 'fork loads the selected sketch into the editor');
  await example(page, 'author');
  const editor = workbench.locator('textarea');
  const initial = await editor.inputValue();
  const live = workbench.locator('[data-loop-key="pg-live-sha"]');
  const previous = await live.innerText();
  const draft = initial + '\n// Browser check';
  const changed = createHash('sha256').update(draft).digest('hex').slice(0, 12);
  const activate = workbench.getByRole('button', { name: /activate draft/i });
  const rollback = workbench.getByRole('button', { name: /roll back/i });
  await editor.fill(draft);
  assert(await activate.isDisabled() && await rollback.isDisabled(), 'unchecked source cannot activate and has no rollback');
  await workbench.getByRole('button', { name: /check & compare/i }).click();
  await workbench.locator('[data-loop-key="pg-draft-isolation"]').filter({ hasText: changed }).waitFor();
  assert(await live.innerText() === previous && await activate.isEnabled(), 'draft check leaves the live source digest untouched');
  await activate.click();
  await live.filter({ hasText: changed }).waitFor();
  assert(await live.innerText() !== previous && await rollback.isEnabled(), 'activation selects the checked source digest');
  await rollback.click();
  await workbench.getByText(/Rolled back/).waitFor();
  assert(await live.innerText() === previous && await editor.inputValue() === initial, 'rollback restores the previous source and digest without rebuilding');
}

async function gears(page) {
  await example(page, 'gears');
  assert(await page.locator('#gears svg image').count() === 2 && (await page.request.get(origin + '/assets/kinetic-gear.svg')).ok(), 'VectorCraft gear artwork loaded');
  await page.locator('#machine-step').click();
  assert(await page.locator('#machine-phase').textContent() === '20°', 'mechanism step advances an exact tooth');
  await page.locator('#machine-reverse').click();
  assert(await page.locator('#machine-reverse').getAttribute('aria-pressed') === 'true', 'mechanism reverse state is exposed');
  await page.locator('#machine-step').click();
  assert(await page.locator('#machine-phase').textContent() === '0°', 'reverse step is deterministic');
  await page.locator('#gear-drag-surface').focus(); await page.keyboard.press('Home'); await page.keyboard.press('ArrowRight');
  assert(await page.locator('#machine-phase').textContent() === '1°', 'mechanism supports keyboard turning');
  await page.locator('#machine-run').click();
  await page.waitForFunction(() => document.querySelector('#machine-phase').textContent !== '1°');
  await page.locator('#machine-run').click();
  assert(await page.locator('.mechanism').getAttribute('data-state') === 'paused', 'running mechanism can be interrupted');
  const frozen = await page.locator('#drive-gear').getAttribute('transform');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert(await page.locator('#drive-gear').getAttribute('transform') === frozen, 'paused mechanism retains its exact pose');
}

async function counter(page) {
  await example(page, 'counter');
  const demo = page.frameLocator('#counter iframe');
  await demo.getByRole('button', { name: 'Increment counter', exact: true }).click();
  assert((await demo.locator('#app').textContent()).includes('Count: 1'), 'real kit demo changes provider state');
  await demo.getByRole('textbox').fill('5'); await demo.getByRole('textbox').press('Tab');
  await demo.locator('[data-loop-key="status"]').filter({ hasText: /^Ready$/ }).waitFor();
  await demo.getByRole('button', { name: 'Increment counter', exact: true }).press('Enter');
  await demo.locator('#app').filter({ hasText: 'Count: 6' }).waitFor();
  assert((await demo.locator('#app').textContent()).includes('Count: 6'), 'semantic input and keyboard activation work');
  await demo.getByRole('button', { name: 'Stop application', exact: true }).click();
  assert(await demo.locator('#app').textContent() === '', 'demo stop clears owned surface');
  assert((await demo.getByRole('status').textContent()).includes('Disposed'), 'demo awaited disposal acknowledged');
  await demo.getByRole('button', { name: 'Start a fresh application', exact: true }).click();
  assert((await demo.locator('#app').textContent()).includes('Count: 0'), 'demo restart has fresh provider state');
  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  await demo.locator('html[data-theme=dark]').waitFor();
  assert(await theme(page) === 'dark', 'embedded demo follows Playground theme');
}

async function docs(page, pages) {
  const support = await (await page.request.get(origin + '/docs/support.json')).json();
  assert(support.entries.length > 0 && support.capabilityMatrix.length >= 21, 'API catalog and engine capability matrix exported together');
  assert(support.evidenceReceipts?.receiptCount >= 5 && support.evidenceReceipts.staleCount === 0, 'evidence-backed capability matrix receipts are present and fresh');
  assert(support.capabilityMatrix.find(item => item.id === 'gpu-resources').hosts.browser.status === 'experimental', 'GPU lifecycle helper is not advertised as a complete GPU platform');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Docs', exact: true }).click();
  await page.waitForURL(origin + '/docs/index.html');
  assert(await page.locator('.sidebar [aria-current="page"]').textContent() === 'Overview', 'current page marker');
  await page.locator('.sidebar').getByRole('link', { name: 'Concepts', exact: true }).click();
  await page.locator('.toc').getByRole('link', { name: 'Resources, scopes and disposal', exact: true }).click();
  assert(new URL(page.url()).hash === '#resources-scopes-and-disposal', 'TOC resolves real heading');
  const trigger = page.getByRole('button', { name: 'Search documentation', exact: true });
  await trigger.click();
  assert(await focused(page.getByRole('searchbox')), 'search focuses input');
  await page.getByRole('searchbox').fill('Capability support');
  await page.locator('.search-results a').first().waitFor();
  assert((await page.locator('.search-results a').first().textContent()).includes('Capability support'), 'search finds catalog');
  await page.keyboard.press('Escape');
  assert(await focused(trigger), 'search close restores focus');
  const previous = await theme(page);
  await page.locator('.theme-toggle').click(); assert(await theme(page) !== previous, 'theme switches');
  const routes = pages.map(page => page.id);
  assert(['installation', 'quickstart', 'guides/providers', 'guides/composition', 'guides/native', 'reference/cli', 'reference/compatibility', 'reference/support', 'examples', 'roadmap'].every(route => routes.includes(route)), 'core guides remain published');
  for (const route of routes) {
    await page.goto(`${origin}/docs/${route}.html`);
    assert(await page.locator('article h1').count() === 1, 'canonical heading ' + route);
    const markdown = await page.request.get(await page.locator('.page-meta a').evaluate(a => a.href));
    const source = await markdown.text();
    assert(markdown.ok() && source.includes('Loop Kit developer preview') && source.includes(`/docs/${route}.html`), 'Markdown alternative ' + route);
  }
  const search = await (await page.request.get(origin + '/docs/search-index.json')).json();
  const llms = await (await page.request.get(origin + '/llms.txt')).text();
  assert(!/development-alpha|ENGINEERING_PLAN|agent-prompts|execution-plan|TickTick/.test(JSON.stringify(search) + llms), 'internal material absent from search and agent router');
  for (const path of ['/docs/design/agent-prompts.html', '/docs/architecture/evidence.html', '/README.md', '/content.ts']) assert((await page.request.get(origin + path)).status() === 404, 'nonpublic path absent ' + path);
}

async function narrow(page) {
  await page.setViewportSize({ width: 360, height: 844 });
  await page.goto(origin + '/docs/roadmap.html');
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  assert(await page.locator('.sidebar').isVisible(), 'mobile menu opens');
  await page.keyboard.press('Escape');
  assert(await page.locator('.menu-toggle').getAttribute('aria-expanded') === 'false', 'mobile Escape closes menu');
  assert(await fits(page), 'mobile documentation has no page-level horizontal overflow');
  await capture(page, 'docs-mobile');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(origin + '/');
  await page.locator('[data-live] .pass-plane canvas').waitFor();
  assert(await page.locator('main h1').isVisible() && await page.locator('#install').isVisible(), 'reduced motion keeps landing and CLI visible');
  for (const width of [1366, 768, 390, 360, 320]) {
    await page.setViewportSize({ width, height: width === 320 ? 640 : width === 1366 ? 768 : 844 });
    assert(await page.locator('#install .code-block').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight && el.getBoundingClientRect().top >= 0 && el.querySelector('button').offsetHeight >= 44 && parseFloat(getComputedStyle(el.querySelector('code')).fontSize)>=14), `${width}px first screen contains full command and Copy`);
    assert(await fits(page), `${width}px landing has no horizontal overflow`);
    assert(await page.locator('#install pre').evaluateAll(blocks => blocks.length > 0 && blocks.every(el => el.clientWidth && el.scrollWidth <= el.clientWidth)), `${width}px CLI commands wrap without horizontal scrolling`);
    await capture(page, `cover-${width}`);
  }
  await page.locator('#install').screenshot({ path: root + '/cli-mobile.png' });
  await example(page, 'gears');
  assert(await page.locator('#machine-run').isDisabled(), 'reduced motion disables continuous mechanism playback');
  await page.locator('#machine-step').click();
  assert(await page.locator('#machine-phase').textContent() === '20°', 'manual mechanism remains usable with reduced motion');
}

async function onboarding() {
  const page = await openPage({viewport:{width:1366,height:768}});
  for (const anchor of ['published-packages-versus-cli-channel','save-and-review-the-installer','portable-zip','2-build-a-browser-counter-typescript-host-kit']) {
    await page.goto(origin + '/', {waitUntil:'networkidle'});
    await page.locator(`a[href$="#${anchor}"]`).first().click();
    await page.waitForURL(url => url.hash === `#${anchor}`, {waitUntil:'networkidle'});
    const heading=page.locator(`article [id="${anchor}"]`);
    const top=(await heading.boundingBox()).y;
    assert(top>70 && top<140 && await page.locator(`.toc a[aria-current=location][href="#${anchor}"]`).count() === 1, `deep link and current reading rail agree: ${anchor}`);
    if (anchor==='portable-zip') {
      const zip='https://github.com/isaac10334/loop/releases/download/v0.3.0/loop-windows-x64.zip';
      for (const suffix of ['', '.sha256']) assert(await page.locator(`article a[href="${zip}${suffix}"]`).first().isVisible(), `real portable release link ${suffix || 'ZIP'}`);
    }
  }
  await page.setViewportSize({width:320,height:640});
  for (const guide of ['installation','quickstart']) {
    await page.goto(`${origin}/docs/${guide}.html`,{waitUntil:'networkidle'});
    assert(await page.locator('article pre, article .table-scroll').evaluateAll(items => items.every(el => el.scrollWidth<=el.clientWidth+1)), `${guide}: mobile commands and tables fit inside the reading column`);
    assert(await page.locator('article .copy-code').first().evaluate(el => el.offsetHeight>=44), `${guide}: touch-sized copy action`);
  }
  await page.close();
}

async function bookmarks() {
  const page = await openPage({viewport:{width:768,height:900}});
  for (const [legacy, target] of [
    ['cloud-workbench','marketplace/'], ['capability-studio','playground/?example=studio'],
    ['playground','playground/?example=counter'], ['landing-capabilities','docs/reference/support.html'],
  ]) {
    await page.goto(`${origin}/?ignore=discard#${legacy}`,{waitUntil:'commit'});
    await page.waitForURL(`${origin}/${target}`,{waitUntil:'networkidle'});
    assert(page.url() === `${origin}/${target}`, `legacy #${legacy} resolves inside deployment without forward parameters`);
  }
  await page.goto(origin+'/#agent-setup');
  await page.locator('details#agent-setup[open]').waitFor();
  assert(await page.locator('#wizard-goal-input').isVisible(),'old agent setup bookmark opens the wizard');
  await page.close();
}

async function staticReading() {
  const page = await openPage({ javaScriptEnabled: false, viewport: { width: 360, height: 844 } });
  await page.goto(origin);
  assert(page.url() === origin + '/' && await page.locator('main h1').isVisible() && await fits(page), 'extensionless landing resolves to a readable Pages root without JavaScript');
  assert(await page.locator('[data-press]').getByRole('img', { name: /press/i }).evaluate(img => img.naturalWidth > 0 && img.checkVisibility()) &&
    await page.locator('#install pre').first().isVisible(), 'static press poster and installation remain available');
  await page.getByRole('link', { name: /compare both proofs/i }).click();
  await page.waitForURL(origin + story);
  assert(await page.locator('article h1').isVisible() && await fits(page) &&
    await page.locator('[data-press-figure] img').evaluateAll(images => images.length === 2 && images.every(img => img.naturalWidth && img.alt && img.checkVisibility())), 'no-script comparison opens a readable story with both proof images');
  const film = page.locator('[data-film]');
  await film.locator('summary').click();
  const frames = await film.locator('[data-film-proof]:visible a').evaluateAll(links => links.map(a => a.href));
  assert(frames.length === 3 && new Set(frames).size === 3 && frames.every(href => href.startsWith(origin + '/film/')), 'no-script film exposes all captured frames and state');
  await page.goto(origin + '/cloud/');
  assert(await page.locator('[data-cloud-catalog] a').isVisible() && await fits(page), 'Cloud exposes the JSON catalog without scripts');
  await page.close();
}

try {
  const page = await openPage({ viewport: { width: 1440, height: 1000 } });
  const build = await (await page.request.get(origin + '/docs/build-receipt.json')).json();
  receipt.contentSha256 = build.contentSha256;
  await landing(page);
  await releaseStory(page);
  await page.goto(origin + '/cloud/');
  assert(await page.locator('[data-kits=alpha]').isVisible() && !await page.locator('[data-kits=origin]').count(), 'Cloud offers the curated Registry without operator setup');
  await studioExample(page);
  await gears(page);
  await counter(page);
  await docs(page, build.pages);
  await narrow(page);
  await onboarding();
  await staticReading();
  await bookmarks();
  await sourceDesk(await openPage());
  assert(receipt.consoleErrors.length === 0, 'no console errors'); assert(receipt.pageErrors.length === 0, 'no page errors'); assert(receipt.failedRequests.length === 0, 'no failed requests');
  await writeFile(root + '/receipt.json', JSON.stringify(receipt, null, 2));
  console.log(JSON.stringify({ ...receipt, artifacts: root }, null, 2));
} catch (error) {
  await writeFile(root + '/receipt.json', JSON.stringify({ ...receipt, failure: String(error) }, null, 2));
  console.error(`Failed after ${receipt.checks.length} checks; see ${root}/receipt.json`);
  throw error;
} finally { await browser.close(); }
