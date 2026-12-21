/// <reference path="../markdown.d.ts" />
/** The entire publication allowlist. Nothing else in this directory is discovered. */
import release from './posts/loop-kit-0-3-0.md' with { type: 'text' };
import launch from './posts/loop-kit-0-2-0.md' with { type: 'text' };

export const covers = {
  halftone: 'press/art/halftone.webp',
  engraving: 'press/art/engraving.webp',
};

export interface Post {
  slug: string;
  title: string;
  subtitle?: string;
  summary: string;
  author: string;
  published: string;
  updated?: string;
  cover: keyof typeof covers;
  alt: string;
  release?: string;
  markdown: string;
}

export const posts: readonly Post[] = [{
  slug: 'loop-kit-0-3-0',
  title: 'Loop Kit 0.3.0',
  subtitle: 'The first public Registry on Loop Cloud',
  summary: 'Browse the read-only Registry, try a replacement Component without changing a saved launch, and find the Rust and TypeScript versions to upgrade.',
  author: 'Loop Kit',
  published: '2026-12-21',
  cover: 'halftone',
  alt: 'The moth from the optical press, printed in two inks with a halftone screen.',
  release: '0.3.0',
  markdown: release,
}, {
  slug: 'loop-kit-0-2-0',
  title: 'Loop Kit 0.2.0',
  subtitle: 'Two prints, one moth. What changed?',
  summary: 'Put the inks a little out of register and compare two screens. A printing experiment about a disappearing draft, a yellow triangle and what a program ought to remember.',
  author: 'Loop Kit',
  published: '2026-12-17',
  cover: 'engraving',
  alt: 'A moth printed in deep petrol and vermilion with fine engraved lines across its wings.',
  release: '0.2.0',
  markdown: launch,
}];
