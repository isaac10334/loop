import { constants, linkSync, unlinkSync } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { decodeRelease, MAX_BUNDLE, type Release, type ReleasePin } from './schema';

// The caller owns this private directory and its ancestors. No registry, search
// path, or provider participates in resolving a release.
function entry(directory: string, expected: ReleasePin) {
  const { release, world, profile } = expected;
  if (typeof release !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(release))
    throw new Error('Expected an exact sha256 release pin');
  if (!directory) throw new Error('Expected a private release directory');
  const root = resolve(directory);
  return { root, path: join(root, release.slice(7) + '.json'), pin: { release, world, profile } };
}

async function checkDirectory(root: string) {
  if (!(await lstat(root)).isDirectory()) throw new Error('Unsafe release directory');
}

async function readVerified({ root, path, pin }: ReturnType<typeof entry>) {
  await checkDirectory(root);
  const before = await lstat(path);
  if (!before.isFile() || before.size > MAX_BUNDLE) throw new Error('Unsafe or oversized release');
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
  const file = await open(path, flags);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== before.size || stat.ino !== before.ino || stat.dev !== before.dev)
      throw new Error('Linked or changing release');
    const buffer = new Uint8Array(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error('Changing release');
    const bytes = buffer.subarray(0, offset);
    return { bytes, release: decodeRelease(bytes, pin) };
  } finally {
    await file.close();
  }
}

/** Validate a snapshot before publishing. Never replace an existing entry, even if corrupt. */
export async function importRelease(directory: string, bytes: Uint8Array, expected: ReleasePin): Promise<void> {
  const target = entry(directory, expected);
  if (bytes.byteLength > MAX_BUNDLE) throw new Error('Oversized release');
  const snapshot = new Uint8Array(bytes);
  decodeRelease(snapshot, target.pin);
  await mkdir(target.root, { recursive: true, mode: 0o700 });
  await checkDirectory(target.root);
  const temporary = join(target.root, randomUUID() + '.tmp');
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(snapshot);
    } finally {
      await file.close();
    }
    // Hard-link creation is atomic and fails on collision. Remove the temporary
    // name in the same turn so local readers see a single link.
    try {
      linkSync(temporary, target.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      await readVerified(target);
    }
  } finally {
    unlinkSync(temporary);
  }
}

export async function resolveExact(directory: string, expected: ReleasePin): Promise<Release> {
  return (await readVerified(entry(directory, expected))).release;
}

export async function exportRelease(directory: string, expected: ReleasePin): Promise<Uint8Array> {
  return (await readVerified(entry(directory, expected))).bytes;
}
