/** Explicit version bump helper for Loop Kit npm packages and Rust workspace crates.
 * @example bun run release:bump 0.1.2
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { packages, root } from './packages';

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
// Only the CLI and host inherit the workspace version. A coordinated bump
// must not manufacture unavailable core, CapTP or private cloud dependencies.
const INTERNAL_CRATES = ['loop-host'];

export function bumpCargoToml(content: string, version: string, isRoot: boolean): string {
  let next = content;
  if (isRoot) {
    const sectionRe = /(\[workspace\.package\][\s\S]*?\r?\nversion\s*=\s*")[^"]+(")/;
    if (!sectionRe.test(next)) {
      throw new Error('Could not find [workspace.package] version in Cargo.toml');
    }
    next = next.replace(sectionRe, `$1${version}$2`);
  }
  const pinRe = new RegExp(
    `((?:${INTERNAL_CRATES.join('|')})\\s*=\\s*\\{[^}]*\\bversion\\s*=\\s*")=[^"]+(")`,
    'g',
  );
  next = next.replace(pinRe, `$1=${version}$2`);
  return next;
}

function main() {
  const args = process.argv.slice(2);
  let cratesOnly = false;
  let npmOnly = false;
  let version: string | undefined;

  for (const arg of args) {
    if (arg === '--crates-only') cratesOnly = true;
    else if (arg === '--npm-only') npmOnly = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else if (!version) version = arg;
    else throw new Error(`Unexpected argument: ${arg}`);
  }

  if (!version || !SEMVER_RE.test(version)) {
    throw new Error('Usage: bun run release:bump <semver> [--crates-only | --npm-only]');
  }
  if (cratesOnly && npmOnly) {
    throw new Error('Cannot specify both --crates-only and --npm-only');
  }

  const changed: string[] = [];

  if (!cratesOnly) {
    for (const pkg of packages) {
      const manifestPath = join(pkg.path, 'package.json');
      const raw = readFileSync(manifestPath, 'utf8');
      const manifest = JSON.parse(raw) as Record<string, unknown>;
      if (manifest.version !== version) {
        manifest.version = version;
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
        changed.push(relative(root, manifestPath).replaceAll('\\', '/'));
      }
    }
  }

  if (!npmOnly) {
    const rootCargoPath = join(root, 'Cargo.toml');
    const rootCargoRaw = readFileSync(rootCargoPath, 'utf8');
    const rootCargoNext = bumpCargoToml(rootCargoRaw, version, true);
    if (rootCargoNext !== rootCargoRaw) {
      writeFileSync(rootCargoPath, rootCargoNext, 'utf8');
      changed.push('Cargo.toml');
    }

    const cratesDir = join(root, 'crates');
    for (const dir of readdirSync(cratesDir)) {
      const cargoPath = join(cratesDir, dir, 'Cargo.toml');
      if (!existsSync(cargoPath)) continue;
      const raw = readFileSync(cargoPath, 'utf8');
      const next = bumpCargoToml(raw, version, false);
      if (next !== raw) {
        writeFileSync(cargoPath, next, 'utf8');
        changed.push(`crates/${dir}/Cargo.toml`);
      }
    }
  }

  if (changed.length === 0) {
    console.log(`All selected manifests already at ${version}.`);
  } else {
    console.log(`Bumped to ${version}:`);
    for (const file of changed) {
      console.log(`  - ${file}`);
    }
  }
  console.log('\nNext steps:');
  if (!npmOnly) console.log('  1. Run `cargo check --workspace` to refresh Cargo.lock');
  if (!cratesOnly) console.log('  2. Sync bun.lock workspace versions and starter pins, then run `bun run release:prepare --base <previous-npm-sha>`');
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
