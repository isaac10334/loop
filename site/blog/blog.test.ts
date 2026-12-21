import { expect, test } from 'bun:test';
import { blogPublication } from './index';
import { posts, type Post } from './posts';

const base = new URL('https://example.test/team/loop/');
const launch = posts.find(post => post.slug === 'loop-kit-0-2-0')!;
const second: Post = {
  ...launch,
  slug: 'what-next',
  title: 'Red & blue',
  author: 'A & B',
  summary: 'A "second" story <about> two inks.',
  published: '2027-01-01',
  updated: '2027-01-04',
  release: undefined,
  markdown: '## Follow the marks\n\n[First story](./loop-kit-0-2-0.md#the-cursor-was-still-there) and [here](#follow-the-marks).',
};

test('the public manifest contains only declared pages, feed, styles and Markdown', () => {
  const { pages, files } = blogPublication(base);
  expect(pages.map(page => page.path).sort()).toEqual([
    'blog/index.html', ...posts.map(post => `blog/${post.slug}/index.html`),
  ].sort());
  expect(Object.keys(files).sort()).toEqual([
    'blog/blog.css', 'blog/rss.xml', ...posts.map(post => `blog/${post.slug}/index.md`),
  ].sort());
  expect(JSON.stringify({ pages, files })).not.toMatch(/blog\.test\.ts|AGENTS\.md|site\/blog\/|README\.md\"|:::press/);
  expect(pages[0]!.body).toContain('href="loop-kit-0-2-0/"');
  expect(pages[0]!.head).toContain('href="https://example.test/team/loop/blog/"');
});

test('the launch story works without JS and links into the same Pages deployment', () => {
  const { pages, files } = blogPublication(base);
  const page = pages.find(page => page.href === 'blog/loop-kit-0-2-0/')!;
  expect(page.head).toContain('rel="canonical" href="https://example.test/team/loop/blog/loop-kit-0-2-0/"');
  expect(page.head).toContain('content="https://example.test/team/loop/press/art/engraving.webp"');
  expect(page.head).toContain('property="og:image:alt"');
  expect(page.head).toContain('rel="alternate" type="text/markdown" href="index.md"');
  expect(page.body.match(/<h1\b/g)).toHaveLength(1);
  expect(page.body).toContain('<div data-press-figure>');
  for (const index of [0,1,2]) {
    expect(page.body).toContain(`../../film/${index}.png`);
    expect(files['blog/loop-kit-0-2-0/index.md']).toContain(`https://example.test/team/loop/film/${index}.png`);
  }
  for (const name of ['halftone', 'engraving']) {
    expect(page.body).toContain(`<img src="../../press/art/${name}.webp"`);
    expect(files['blog/loop-kit-0-2-0/index.md']).toContain(`https://example.test/team/loop/press/art/${name}.webp`);
  }
  expect(page.body).toContain('../../playground/?example=press&amp;screen=engraving&amp;register=0');
  expect(page.body).toContain('href="../../docs/installation.html"');
  expect(page.body).toContain('href="#the-cursor-was-still-there"');
  expect(page.body).toContain('class="copy-code"');
  expect(page.body).toContain('https://github.com/isaac10334/loop/releases/tag/v0.2.0');
  expect(files['blog/loop-kit-0-2-0/index.md']).toContain('https://example.test/team/loop/docs/installation.html');
  expect(page.text).toContain('yellow triangle');
  expect(page.text).not.toMatch(/docs\/public|https:\/\/|:::press/);
});

test('the architecture story links to the live alpha and compares all providers without JS', () => {
  const {pages,files} = blogPublication(base);
  const page = pages.find(page => page.href === 'blog/loop-kit-0-3-0/')!;
  expect(page.body).toContain('href="../loop-kit-0-2-0/"');
  expect(page.body).toContain('href="../../docs/reference/cli.html"');
  expect(page.body).toContain('href="../../marketplace/"');
  expect(page.body).toContain('https://registry.ijharvey456.workers.dev');
  expect(page.body.match(/blog-tint warm/g)).toHaveLength(4);
  expect(page.body.match(/blog-tint cool/g)).toHaveLength(2);
  const source = files['blog/loop-kit-0-3-0/index.md']!;
  expect(source).toContain('| Wasm Component | 17, 8, 0 | 17, 8, 0 |');
  expect(source).not.toContain(':::palette');
  expect(files['blog/rss.xml']).toContain('https://example.test/team/loop/blog/loop-kit-0-3-0/');
});

test('the next post gets a stable route, deep links, dates, escaped social tags and RSS', () => {
  const { pages, files } = blogPublication(base, [launch, second]);
  expect(pages.map(page => page.href)).toEqual(['blog/', 'blog/what-next/', 'blog/loop-kit-0-2-0/']);
  const page = pages[1]!;
  expect(page.body).toContain('href="../loop-kit-0-2-0/#the-cursor-was-still-there"');
  expect(page.body).toContain('<h2 id="follow-the-marks">');
  expect(page.body).toContain('Updated <time datetime="2027-01-04"');
  expect(page.body).not.toContain('Release notes');
  expect(page.head).toContain('content="A &quot;second&quot; story &lt;about&gt; two inks."');
  const rss = files['blog/rss.xml']!;
  expect(rss).toContain('href="https://example.test/team/loop/blog/rss.xml"');
  expect(rss).toContain('<dc:creator>A &amp; B</dc:creator>');
  expect(rss).toContain('<pubDate>Fri, 01 Jan 2027 00:00:00 GMT</pubDate>');
  expect(rss).toContain('<guid isPermaLink="true">https://example.test/team/loop/blog/what-next/</guid>');
  expect(rss.indexOf('<title>Red &amp; blue</title>')).toBeGreaterThan(0);
  expect(rss.indexOf('Red &amp; blue')).toBeLessThan(rss.indexOf(launch.title));
  expect(files['blog/what-next/index.md']).toContain('https://example.test/team/loop/blog/loop-kit-0-2-0/#the-cursor-was-still-there');
});

test('bad metadata, invalid dates and ambiguous or traversing routes fail closed', () => {
  expect(() => blogPublication(base, [launch, launch])).toThrow('duplicate');
  for (const fields of [
    { slug: '../keys' }, { slug: 'Wrong Case' }, { slug: 'a%2fb' }, { published: '2027-02-29' },
    { published: 'yesterday' }, { updated: '2020-01-01' }, { author: ' ' }, { summary: '\0' },
    { cover: 'constructor' }, { alt: '' }, { release: '^1.2.3' }, { release: '0.2' }, { markdown: '' },
  ]) expect(() => blogPublication(base, [{ ...launch, ...fields } as Post])).toThrow();
});

test('reject private source links, unsafe protocols and unrecognized embed options', () => {
  for (const markdown of [
    '[private](../../../docs/AGENTS.md)', '[draft](../README.md)', '[bad](//bad.example/x)',
    '[bad](javascript:alert%281%29)', '![bad](data:text/html,test)', '[bad](https://user@host.test/)',
    ':::press engraving extra', ':::press eval', ':::unknown x', ':::press halftone\n\n:::press engraving',
    ':::film other', ':::film triangle extra', ':::film triangle\n\n:::film triangle',
    '# Two titles', '## Proofs',
  ]) expect(() => blogPublication(base, [{ ...second, markdown }])).toThrow();
  const markdown = '<script>alert(1)</script>\n\n:::press halftone\n\n`<img onerror="bad">`';
  const { pages } = blogPublication(base, [{ ...second, markdown }]);
  expect(pages[1]!.body).not.toMatch(/<script|<img onerror/i);
  expect(pages[1]!.body).toContain('screen=halftone&amp;register=0');
});
