/// <reference path="./markdown.d.ts" />
/** Explicit PUBLIC publication allowlist. Never discover repository Markdown recursively. */
import overview from '../docs/public/overview.md' with { type: 'text' };
import installation from '../docs/public/installation.md' with { type: 'text' };
import quickstart from '../docs/public/quickstart.md' with { type: 'text' };
import concepts from '../docs/public/concepts.md' with { type: 'text' };
import nativeGuide from '../docs/public/native.md' with { type: 'text' };
import providers from '../docs/public/providers.md' with { type: 'text' };
import marketplace from '../docs/public/marketplace.md' with { type: 'text' };
import composition from '../docs/public/composition.md' with { type: 'text' };
import examples from '../docs/public/examples.md' with { type: 'text' };
import cli from '../docs/public/cli.md' with { type: 'text' };
import compatibility from '../docs/public/compatibility.md' with { type: 'text' };
import roadmap from '../docs/public/roadmap.md' with { type: 'text' };
import capabilities from '../packages/capabilities/README.md' with { type: 'text' };
import host from '../packages/host/README.md' with { type: 'text' };
import ui from '../packages/ui/README.md' with { type: 'text' };
import scripting from '../packages/scripting/README.md' with { type: 'text' };
import workspace from '../packages/workspace/README.md' with { type: 'text' };
import hostBrowser from '../packages/host-browser/README.md' with { type: 'text' };
import hostNative from '../packages/host-native/README.md' with { type: 'text' };
import componentPolyengine from '../packages/component-polyengine/README.md' with { type: 'text' };
import { supportMarkdown } from './support';
import { distribution } from './distribution';
import supportIntro from '../docs/public/support.md' with { type: 'text' };

export type PageGroup = 'Get started' | 'Guides' | 'Reference' | 'Advanced APIs';
export interface DocPage {
  id: string; title: string; group: PageGroup; sourcePath: string; markdown: string;
  status: 'current' | 'reference' | 'proposal'; package?: string; notice?: string;
}
const guide = (id: string, title: string, group: PageGroup, file: string, markdown: string): DocPage => ({ id, title, group, sourcePath: `docs/public/${file}.md`, markdown, status: 'current' });
// The source package README remains authoritative. The publication adds the channel, and
// omits references to applications outside this distribution from introductory prose.
export function publicReference(source: string) {
  return source.replace('without Station, a DOM', 'without a DOM')
    .replace('without Station or a DOM', 'without a DOM')
    .replace('credentials, Station state or execution engine', 'credentials or execution engine')
    .replace('never host or Station', 'never host')
    .replace('The official Rust native kit (initial desktop adapter: **Windows only**)', 'The workspace adapter for the Rust native kit (**Windows only**)')
    .replace('Source-built CLI run/dev/stop/restart', 'CLI run/dev/stop/restart');
}
function api(name: string, title: string, source: string): DocPage {
  const packageName = `@loop-kit/${name}`;
  const version = Object.entries(distribution.npm).find(([id])=>id === packageName)?.[1];
  const visibility = version ? `Published on npm: \`${packageName}@${version}\`. This page describes current source.` :
    `Source only. \`${packageName}\` is a private workspace package, not an npm installation target.`;
  const markdown = publicReference(source).replace(/^(# .*)$/m,`$1\n\n> ${visibility} [See installation options](../../docs/public/installation.md).`);
  return { id: `reference/${name}`, title, group: 'Advanced APIs', sourcePath: `packages/${name}/README.md`, markdown, status: 'reference', package: name };
}
/** Every HTML page, search item, sitemap entry and agent export comes from this list. */
export const pages: readonly DocPage[] = [
  guide('index', 'Overview', 'Get started', 'overview', overview),
  guide('examples', 'Runnable examples', 'Get started', 'examples', examples),
  guide('installation', 'Installation', 'Get started', 'installation', installation),
  guide('quickstart', 'Quickstart: Rust and TypeScript', 'Get started', 'quickstart', quickstart),
  guide('concepts', 'Concepts', 'Get started', 'concepts', concepts),
  guide('guides/providers', 'Capabilities and providers', 'Guides', 'providers', providers),
  guide('guides/composition', 'Composition and host kits', 'Guides', 'composition', composition),
  guide('guides/marketplace', 'Publish and fork', 'Guides', 'marketplace', marketplace),
  guide('guides/native', 'Rust and native applications', 'Guides', 'native', nativeGuide),
  guide('reference/cli', 'CLI and configuration', 'Reference', 'cli', cli),
  guide('reference/compatibility', 'Languages and compatibility', 'Reference', 'compatibility', compatibility),
  guide('reference/support', 'Capability support', 'Reference', 'support', supportIntro + '\n' + supportMarkdown()),
  guide('roadmap', 'Roadmap and limits', 'Reference', 'roadmap', roadmap),
  api('capabilities', 'Capability definitions', capabilities),
  api('host', 'Resource host', host), api('ui', 'Semantic UI', ui),
  api('host-browser', 'Browser host kit', hostBrowser), api('host-native', 'Native host kit', hostNative),
  api('component-polyengine', 'Component worker adapter', componentPolyengine),
  api('scripting', 'Authored execution', scripting), api('workspace', 'Source/build contracts', workspace),
];
