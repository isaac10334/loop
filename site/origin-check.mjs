/** Offline rehearsal. Treat both HTTPS origins as URL bases only. Never fetch or run the installer. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { destinations } from './destinations.ts';
import { distribution } from './distribution.ts';
import { siteBase } from './exports.ts';
import { alphaOrigin } from './workbench/kit-panel.ts';

const pages = siteBase();
const candidate = siteBase(process.argv[2] ?? 'https://preview.invalid/');
assert.equal(candidate.protocol, 'https:');
assert.equal(candidate.pathname, '/');
assert.notEqual(candidate.origin, pages.origin);
const output = path => readFile(new URL('../target/site/' + path, import.meta.url));

async function inspect(html, url) {
  const links = new Set();
  const ids = new Set();
  const assets = new Set();
  let canonical, command = '';
  await new HTMLRewriter()
    .on('link[rel=canonical]', { element(node) { canonical = node.getAttribute('href'); } })
    .on('link[rel=stylesheet], link[rel=preload], script[src], iframe[src], img[src]', { element(node) {
      assets.add(new URL(node.getAttribute('src') ?? node.getAttribute('href'), url).href);
    } })
    .on('a[href]', { element(node) {
      links.add(new URL(node.getAttribute('href').replaceAll('&amp;', '&'), url).href);
    } })
    .on('#install pre code', { text(chunk) { command += chunk.text; } })
    .on('[id]', { element(node) { ids.add(node.getAttribute('id')); } })
    .transform(new Response(html)).text();
  return { canonical, command, links, ids, assets };
}

const routes = ['', 'cloud/', 'marketplace/', 'playground/'];
function rehearse(base) {
  const { files } = destinations(base);
  return Promise.all(routes.map(async path => {
    const url = new URL(path, base);
    const page = await inspect(files[path + 'index.html'], url);
    assert.equal(page.canonical, url.href);
    for (const asset of page.assets) {
      assert(asset.startsWith(base.href), url.href + ' escaped site base: ' + asset);
      assert(await Bun.file(new URL('../target/site/' + asset.slice(base.href.length), import.meta.url)).exists(),
        url.href + ' missing asset ' + asset);
    }
    const targets = ['#agent-setup', 'cloud/', 'marketplace/', 'playground/', 'docs/installation.html'];
    if (!path) {
      targets.push('#workspace', 'docs/installation.html#save-and-review-the-installer', 'docs/quickstart.html');
      // The legacy #playground link lives in noscript. browser-check verifies its redirect.
      for (const id of ['agent-setup', 'workspace', 'install', 'browser-app', 'cloud-workbench', 'capability-studio', 'landing-capabilities']) {
        assert(page.ids.has(id), url.href + ' missing #' + id);
      }
      assert.equal(page.command, Bun.escapeHTML(distribution.windows.installCommand));
      assert(page.links.has('https://isaac10334.github.io/loop/install.ps1'));
    }
    if (path === 'cloud/') targets.push(alphaOrigin + '/api/v1/featured-kits');
    if (path === 'playground/') {
      for (const id of ['press', 'code', 'relay', 'transform', 'author', 'studio', 'counter', 'gears']) {
        targets.push('playground/?example=' + id + '#' + id);
        assert(page.ids.has(id), url.href + ' missing #' + id);
      }
    }
    if (path === 'marketplace/') targets.push('playground/?example=press&screen=halftone&register=0');
    for (const target of targets) {
      assert(page.links.has(new URL(target, base).href), url.href + ' missing ' + target);
    }
    return files[path + 'index.html'];
  }));
}

const original = await rehearse(pages);
await rehearse(candidate);
assert.deepEqual(await rehearse(pages), original, 'restoring the Pages base changed the rendered pages');
for (const [index, path] of routes.entries()) {
  // buildEditor stamps the local tool digests after rendering the page.
  const html = (await output(path + 'index.html')).toString();
  const rendered = path === 'playground/' ? html.replace(/ data-tool-pins="[^"]+"/, '') : html;
  assert(rendered === original[index], 'Rebuild with the default Pages base for ' + path);
}
const installation = await output('docs/installation.html');
for (const base of [pages, candidate]) {
  const guide = await inspect(installation, new URL('docs/installation.html', base));
  assert(guide.ids.has('save-and-review-the-installer'));
  assert(guide.links.has(new URL('install.ps1', base).href));
  assert(guide.links.has(distribution.windows.zip));
  assert(guide.links.has(distribution.windows.checksum));
}
assert((await output('install.ps1')).equals(await readFile(new URL('../scripts/manage.ps1', import.meta.url))));
console.log('Offline routes and installer verified:', pages.href, '→', candidate.href, '→', pages.href);
