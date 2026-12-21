import { posix } from 'node:path';
import { pages } from '../content';
import { escapeHtml as e, pageHref, renderMarkdown, resolveLink } from '../render';
import { covers, type Post } from './posts';
import { filmMarkup, frames } from '../film/markup';

interface PressFigure { name: 'press'; screen: 'halftone' | 'engraving' }

function parseEmbed(line: string): PressFigure {
  const [name, screen, extra] = line.split(' ');
  if (name !== ':::press' || (screen !== 'halftone' && screen !== 'engraving') || extra !== undefined) {
    throw Error('Unknown blog embed or invalid options: ' + line);
  }
  return { name: 'press', screen };
}

/** The shared press client replaces only the comparison. The links and caption survive. */
function comparison({ screen }: PressFigure, base: URL) {
  const recipe = `playground/?example=press&screen=${screen}&register=0`;
  const proofs = [
    { label: 'Halftone', path: covers.halftone, alt: 'Two-ink moth with a field of dots on its wings.' },
    { label: 'Engraving', path: covers.engraving, alt: 'The same moth with fine lines in place of the dots.' },
  ];
  const caption = 'Nocturne 02 · Deep petrol and vermilion. Compare the patch of sky between the antennae.';
  return {
    html: `<figure class="blog-figure" id="proofs">
      <div data-press-figure><div class="blog-proof-pair">${proofs.map(proof => `<a href="../../${proof.path}">
        <img src="../../${proof.path}" width="1200" height="960" alt="${proof.alt}"><span>${proof.label}</span></a>`).join('')}</div>
        <p class="blog-meta">Both prints are aligned here. Open either at full size to see the marks.</p>
      </div>
      <figcaption>${caption} <a href="../../${e(recipe)}">Open the ${screen} screen in Playground</a></figcaption>
    </figure>`,
    markdown: proofs.map(proof => `![${proof.label}: ${proof.alt}](${new URL(proof.path, base).href})`).join('\n\n')
      + `\n\n${caption} [Open the ${screen} screen in Playground](${new URL(recipe, base).href})`,
  };
}

function paletteComparison() {
  const rows = ['Rust crate', 'JavaScript package', 'Wasm Component'];
  const warm = '17, 8, 0';
  const cool = '0, 8, 17';
  const caption = 'Palette replies at exposure 17, in RGB. The swatches amplify each channel 15 times so you can see the difference. These are input values, not screenshots.';
  const cell = (rgb: string) => `<td><span class="blog-tint ${rgb === warm ? 'warm' : 'cool'}" aria-hidden="true"></span>${rgb}</td>`;
  return {
    html: `<figure class="blog-figure"><table class="blog-palette"><thead><tr><th scope="col">Provider</th><th scope="col">1.0.0</th><th scope="col">1.1.0</th></tr></thead>
      <tbody>${rows.map((label,i) => `<tr><th scope="row">${label}</th>${cell(warm)}${cell(i === 2 ? warm : cool)}</tr>`).join('')}</tbody></table>
      <figcaption>${caption}</figcaption></figure>`,
    markdown: `| Provider | 1.0.0 | 1.1.0 |\n| --- | --- | --- |\n${rows.map((label,i) => `| ${label} | ${warm} | ${i === 2 ? warm : cool} |`).join('\n')}\n\n${caption}`,
  };
}

export const postHref = (post: Post) => `blog/${post.slug}/`;
const sourcePath = (post: Post) => `site/blog/posts/${post.slug}.md`;

/** Resolve repository links only to other published content. Never fall back to a source tree URL. */
export function article(post: Post, catalog: readonly Post[], base: URL) {
  const url = new URL(postHref(post), base);
  // resolveLink counts path segments back to the site root, including the blog directory.
  const page = { id: postHref(post).slice(0, -1), sourcePath: sourcePath(post) };
  const links = new Map<string, string>();
  function link(href: string): string {
    if (href.startsWith('#') || /^https?:\/\//i.test(href)) {
      const safe = resolveLink(href, page, []);
      if (safe) return safe;
    } else if (/^[a-zA-Z0-9._/-]+\.md(?:#[\w-]+)?$/.test(href) && !href.startsWith('/')) {
      const [path, hash] = href.split('#');
      const target = posix.join(posix.dirname(page.sourcePath), path!);
      const doc = pages.find(doc => doc.sourcePath === target);
      const other = catalog.find(entry => sourcePath(entry) === target);
      const route = doc ? `../../docs/${pageHref(doc.id)}` : other ? `../${other.slug}/` : undefined;
      if (route) {
        const result = route + (hash ? '#' + hash : '');
        links.set(href, new URL(result, url).href);
        return result;
      }
    }
    throw Error(`${post.slug}: unsafe or unpublished blog link: ${href}`);
  }
  const rendered = renderMarkdown(post.markdown, page, [], { resolveLink: link });
  if (rendered.headings.some(h => h.level === 1 || ['main', 'proofs'].includes(h.id))) {
    throw Error(`${post.slug}: reserved article heading`);
  }
  let html = rendered.html;
  let markdown = post.markdown;
  // Require the marker to be an entire Markdown paragraph, never HTML or a code sample.
  const markers = markdown.match(/^:::.*$/gm) ?? [];
  if (new Set(markers.map(marker => marker.split(' ')[0])).size !== markers.length) throw Error(`${post.slug}: only one embed of each kind per article`);
  for (const marker of markers) {
    const embed = marker === ':::palette workshop' ? paletteComparison() : marker === ':::film triangle' ? {
      html: filmMarkup(),
      markdown: frames.map(({ key, action, pixel, stateSha256 }, i) =>
        `[Tick ${i + 1} · ${key}](${new URL(`film/${i}.png`,base)}) ${action} Center: \`${pixel}\`. Scene SHA-256: \`${stateSha256}\`.`).join('\n\n'),
    } : comparison(parseEmbed(marker), base);
    const token = `<p>${marker}</p>`;
    if (!html.includes(token)) throw Error(`${post.slug}: place the embed in its own paragraph`);
    html = html.replace(token, () => embed.html);
    markdown = markdown.replace(marker, () => embed.markdown);
  }
  // Only replace destinations seen by the Markdown renderer, not arbitrary source file references.
  for (const [href, absolute] of links) {
    if (!markdown.includes(`](${href})`)) throw Error(`${post.slug}: use inline links for local destinations`);
    markdown = markdown.replaceAll(`](${href})`, `](${absolute})`);
  }
  const source = `# ${post.title}\n\n${post.subtitle ? post.subtitle + '\n\n' : ''}${post.author} · ${post.published}${post.updated ? ' · Updated ' + post.updated : ''} · [Canonical article](${url.href})\n\n${markdown.trim()}\n`;
  return { html, source };
}
