/** Dependency-free static docs compiler. Markdown imports are bundled by Bun, never fetched by clients. */
import { mkdir, readdir, writeFile, realpath, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pages, publicReference } from "./content";
import { distribution } from './distribution';
import { renderMarkdown, escapeHtml as e, pageHref } from "./render";
import { documentShell } from "./shell";
import { checkSite } from "./check";
import { llmsText, markdownExport, siteBase, sourceName } from './exports';
import { support, capabilityMatrix } from './support';
import { buildDemo } from './demo-build';
import { buildStudio } from './studio/build';
import { buildEditor } from './workbench/editor-build';
import { buildWorkbench } from './workbench/build';
import { verifyPublication } from './publication';
import { renderCapabilityExplorer } from './capability-explorer';
import { destinations, bundles, pressAssets } from './destinations';
const base = siteBase(process.env.DOCS_BASE_URL);

const root = resolve(import.meta.dir, "..");
const publication = join(root, 'target/site');
const output = join(publication, 'docs');
// Only this resolved generated tree may be replaced. Never publish site source/test files.
if (existsSync(publication)) {
  const actual = await realpath(publication), expected = join(await realpath(root), 'target', 'site');
  if (actual !== expected) throw new Error('Site output resolves outside the expected generated directory');
  await rm(publication, { recursive: true, force: true });
}
await mkdir(join(output, "_assets"), { recursive: true });
const extra = destinations(base);
for (const [path, content] of Object.entries(extra.files)) {
  const file = join(publication,path);
  await mkdir(resolve(file,'..'), { recursive:true });
  await writeFile(file,content);
}
for (const asset of pressAssets) await Bun.write(join(publication,asset),Bun.file(join(root,'site',asset)));
for (const [name,entry] of Object.entries(bundles)) {
  const result = await Bun.build({ entrypoints:[join(root,'site',entry)],target:'browser',minify:true });
  if (!result.success) throw new AggregateError(result.logs,entry);
  await Bun.write(join(publication,'assets',name),result.outputs[0]!);
}
await writeFile(join(publication,'favicon.svg'),new Uint8Array(await Bun.file(join(root,'site/favicon.svg')).arrayBuffer()));
await mkdir(join(publication, 'assets'), { recursive: true });
await writeFile(join(publication, 'assets/appearance.css'), (await Promise.all(
  ['visual', 'panel', 'resin'].map(name => Bun.file(join(root, 'site/appearance', name + '.css')).text())
)).join('\n'));
for (const [source, name] of [['site/film/film.css','film.css'],['site/press/press.css','press.css'],['site/labs/labs.css','labs.css'],['site/secondary.css','secondary.css'],['site/assets/kinetic-gear.svg', 'kinetic-gear.svg'], ['site/assets/loop-display.woff2', 'loop-display.woff2'], ['site/assets/Space-Grotesk-LICENSE.txt', 'Space-Grotesk-LICENSE.txt'], ['site/assets/loop-sans.woff2', 'loop-sans.woff2'], ['site/landing.css', 'landing.css'], ['site/assets/DM-Sans-LICENSE.txt', 'DM-Sans-LICENSE.txt']]) {
  await writeFile(join(publication, 'assets', name!), new Uint8Array(await Bun.file(join(root, source!)).arrayBuffer()));
}
await mkdir(join(output, "_source"), { recursive: true });
const hasher = new Bun.CryptoHasher("sha256");
for (const page of pages) { hasher.update(page.sourcePath); hasher.update("\0"); hasher.update(page.markdown); hasher.update("\0"); }
const identity = hasher.digest("hex");
const records: { id: string; source: string; status: string; sha256: string }[] = [];
for (const page of pages) {
  // The browser gets an explorable projection; Markdown/JSON exports retain the complete catalog.
  const webMarkdown = page.id === 'reference/support'
    ? page.markdown.slice(0,page.markdown.indexOf('## Engine capability roadmap and support matrix')) + page.markdown.slice(page.markdown.indexOf('## API support at a glance'))
    : page.markdown;
  const rendered = renderMarkdown(webMarkdown, page, pages);
  if (page.id === 'reference/support') {
    const marker = '<h2 id="api-support-at-a-glance">';
    rendered.html = rendered.html.replace(marker,renderCapabilityExplorer({id:'docs-capabilities'}) + marker);
    rendered.headings.unshift({ id:'docs-capabilities-title', title:'Capability explorer', level:2 });
  }
  if (page.package) {
    const directory = join(root, "packages", page.package, "dist");
    let declarations: string[];
    try { declarations = (await readdir(directory)).filter(file => file === 'index.d.ts'); if (!declarations.length) throw new Error('Missing root declarations'); }
    catch { throw new Error(`Missing ${page.package} declarations; run bun run build before building the docs site.`); }
    rendered.html += '<h2 id="public-api-declarations">Public API declarations</h2><p>Root exports from the current package build. Referenced declaration modules describe these exports; private source subpaths are not public entrypoints.</p>';
    rendered.headings.push({ id: "public-api-declarations", title: "Public API declarations", level: 2 });
    for (const file of declarations) rendered.html += `<details><summary>${e(file)}</summary><div class="code-block"><div class="code-toolbar"><span>TypeScript declarations</span><button class="copy-code" type="button" aria-label="Copy code">Copy</button></div><pre tabindex="0"><code>${e(publicReference(await Bun.file(join(directory, file)).text()))}</code></pre></div></details>`;
  }
  const target = join(output, pageHref(page.id));
  await mkdir(resolve(target, ".."), { recursive: true });
  await writeFile(target, documentShell(page, pages, rendered.html, rendered.headings, identity, base));
  await writeFile(join(output, '_source', sourceName(page.id)), markdownExport(page, pages, base));
  records.push({ id: page.id, source: page.sourcePath, status: page.status, sha256: new Bun.CryptoHasher("sha256").update(page.markdown).digest("hex") });
}
await writeFile(join(output, '_assets/docs.css'), (await Promise.all(['styles.css','docs-theme.css','capability-explorer.css'].map(file => Bun.file(join(root,'site',file)).text()))).join('\n'));
const client = await Bun.build({ entrypoints: [join(root, "site/client.ts")], target: "browser", minify: true });
if (!client.success) throw new AggregateError(client.logs, "Docs client build failed");
await writeFile(join(output, "_assets/docs.js"), await client.outputs[0]!.text());
const search = pages.map(page => ({ title: page.title, group: page.group, href: pageHref(page.id), text: page.markdown.toLowerCase().replace(/[`#*_[\]()>|]/g, " ").replace(/\s+/g, " ") }));
await writeFile(join(output, "search-index.json"), JSON.stringify([...search,...extra.search]));
await writeFile(join(output, "build-receipt.json"), JSON.stringify({ format: "loop-docs-v1", contentSha256: identity, toolchain: `bun@${Bun.version}`, pages: records }, null, 2) + "\n");
// Preserve the source ledger intact; omit internal planning references in its public projection.
const evidenceReceipts = JSON.parse(await Bun.file(join(root, 'site/generated-evidence.json')).text(),
  (key, value) => key === 'authorityEvidence' ? value.replace(/ pending LK-\d+\.$/, ' pending.') : value);
await writeFile(join(output, 'support.json'), JSON.stringify({ format: 'loop-support-v1', reviewedAt: '2026-12-18', distribution: 'Source API coverage; see publishedChannels for released versions.', publishedChannels: distribution, entries: support, capabilityMatrix, evidenceReceipts }, null, 2) + '\n');
await writeFile(join(publication, 'llms.txt'), llmsText(pages, base));
await writeFile(join(publication, 'sitemap.xml'), '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + [...extra.routes, ...pages.map(page => 'docs/' + pageHref(page.id))].map(path => `<url><loc>${e(new URL(path, base).href)}</loc></url>`).join('') + '</urlset>\n');
await buildDemo(join(output, '_demo'));
await buildStudio(join(publication, 'assets'));
await buildWorkbench(join(publication, 'assets'));
await writeFile(join(publication, "install.ps1"), await Bun.file(join(root, "scripts/manage.ps1")).text());
const editorFiles = await buildEditor(publication);
await verifyPublication(publication, pages, base, [...Object.keys(extra.files), ...editorFiles]);
await checkSite(publication, [...Object.keys(extra.files).filter(path => path.endsWith('.html')), 'docs/_demo/index.html', ...pages.map(page => 'docs/' + pageHref(page.id))]);
console.log(`Built ${pages.length} documentation pages from imported Markdown · ${identity.slice(0, 12)}`);
