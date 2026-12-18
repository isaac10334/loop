import { readFileSync } from 'node:fs';
import { escapeHtml as e } from '../render';
import { article, postHref } from './article';
import { covers, posts, type Post } from './posts';

export interface BlogPage {
  path: string;
  href: string;
  title: string;
  description: string;
  head: string;
  body: string;
  text: string;
}

const css = readFileSync(new URL('./blog.css', import.meta.url), 'utf8');
const description = 'Experiments and release stories from Loop Kit.';
const isDate = (date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date))
  && new Date(date).toISOString().slice(0, 10) === date;

function validate(catalog: readonly Post[]) {
  const slugs = new Set<string>();
  for (const post of catalog) {
    const { slug, published, updated, release } = post;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slugs.has(slug)) throw Error(`Invalid or duplicate blog slug: ${slug}`);
    slugs.add(slug);
    for (const value of [post.title, post.summary, post.author, post.alt, post.subtitle ?? '']) {
      if (typeof value !== 'string' || /[\u0000-\u001f\ufffe\uffff]/.test(value)) throw Error(`Invalid metadata for ${slug}`);
    }
    if (![post.title, post.summary, post.author, post.alt, post.markdown].every(value => value.trim())
      || !Object.hasOwn(covers, post.cover) || !isDate(published)
      || (updated !== undefined && (!isDate(updated) || updated < published))
      || (release !== undefined && !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(release))) {
      throw Error(`Invalid blog metadata for ${slug}`);
    }
  }
}

function date(value: string) {
  const label = new Date(value).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });
  return `<time datetime="${value}">${label}</time>`;
}

function feed(catalog: readonly Post[], base: URL) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel>
<title>Loop Kit Blog</title><description>${description}</description><language>en</language>
<link>${e(new URL('blog/', base).href)}</link>
<atom:link href="${e(new URL('blog/rss.xml', base).href)}" rel="self" type="application/rss+xml"/>
${catalog.map(post => {
    const url = e(new URL(postHref(post), base).href);
    return `<item><title>${e(post.title)}</title><link>${url}</link><guid isPermaLink="true">${url}</guid>
<dc:creator>${e(post.author)}</dc:creator><pubDate>${new Date(post.published).toUTCString()}</pubDate>
<description>${e(post.summary)}</description></item>`;
  }).join('\n')}
</channel></rss>\n`;
}

function page(base: URL, body: string, cover: Post | undefined, post?: Post): BlogPage {
  const href = post ? postHref(post) : 'blog/';
  const title = post?.title ?? 'Blog';
  const summary = post?.summary ?? description;
  const url = e(new URL(href, base).href);
  const prefix = post ? '../' : './';
  const head = `<link rel="canonical" href="${url}">
<link rel="stylesheet" href="${prefix}blog.css">
<link rel="alternate" type="application/rss+xml" title="Loop Kit Blog" href="${prefix}rss.xml">
<meta property="og:type" content="${post ? 'article' : 'website'}">
<meta property="og:title" content="${e(post?.title ?? 'Loop Kit Blog')}">
<meta property="og:description" content="${e(summary)}">
<meta property="og:url" content="${url}">
${cover ? `<meta property="og:image" content="${e(new URL(covers[cover.cover], base).href)}">
<meta property="og:image:alt" content="${e(cover.alt)}">
<meta name="twitter:card" content="summary_large_image">` : ''}
${post ? `<link rel="alternate" type="text/markdown" href="index.md">
<meta name="author" content="${e(post.author)}">
<meta property="article:published_time" content="${post.published}">
${post.updated ? `<meta property="article:modified_time" content="${post.updated}">` : ''}` : ''}`;
  // Index visible copy, never the authoring paths, link targets or embed directives.
  const text = `${summary} ${body}`.replace(/<[^>]+>|&(?:#x?[\da-f]+|\w+);/gi, ' ').replace(/\s+/g, ' ').trim();
  return { href, path: href + 'index.html', title, description: summary, head, body: `<main id="main" class="blog" tabindex="-1">${body}</main>`, text };
}

function index(catalog: readonly Post[]) {
  return `<header class="blog-mast"><h1>Blog</h1><a href="rss.xml">Subscribe via RSS</a></header>
    ${catalog.map(post => `<article class="blog-entry">
      <img src="../${covers[post.cover]}" width="1200" height="960" alt="${e(post.alt)}">
      <div><p class="blog-meta">${date(post.published)} · ${e(post.author)}</p>
        <h2><a href="${post.slug}/">${e(post.title)}</a></h2>
        ${post.subtitle ? `<p class="blog-deck">${e(post.subtitle)}</p>` : ''}
        <p>${e(post.summary)}</p><span class="blog-read" aria-hidden="true">Read the story →</span>
      </div></article>`).join('')}`;
}

function story(post: Post, html: string) {
  return `<article class="blog-story">
    <header class="blog-lead">
      <p class="blog-meta"><a href="../">Blog</a> &nbsp;/&nbsp; ${date(post.published)}${post.updated ? ` · Updated ${date(post.updated)}` : ''} · ${e(post.author)}</p>
      <h1>${e(post.title)}</h1>
      ${post.subtitle ? `<p class="blog-deck">${e(post.subtitle)}</p>` : ''}
    </header>
    <div class="blog-prose">${html}</div>
    <footer class="blog-meta"><a href="index.md">Markdown source</a>
      ${post.release ? `<a href="https://github.com/isaac10334/loop/releases/tag/v${post.release}">Release notes · v${post.release}</a>` : ''}
      <a href="../rss.xml">RSS feed</a></footer>
  </article>`;
}

/** Pure build-time projection. The shared shell writes HTML and owns client behavior. */
export function blogPublication(base: URL, catalog: readonly Post[] = posts) {
  validate(catalog);
  const sorted = [...catalog].sort((a, b) => b.published.localeCompare(a.published) || a.slug.localeCompare(b.slug, 'en'));
  const pages = [page(base, index(sorted), sorted[0])];
  const files: Record<string, string> = { 'blog/rss.xml': feed(sorted, base), 'blog/blog.css': css };
  for (const post of sorted) {
    const { html, source } = article(post, sorted, base);
    pages.push(page(base, story(post, html), post, post));
    files[postHref(post) + 'index.md'] = source;
  }
  return { pages, files };
}
