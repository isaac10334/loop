import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { incrementalPackages, builtFiles, cachedCheck, changedFiles, checksFor, fingerprint, localKey } from './preflight';
import { packageJobs } from './package-jobs';

test('path selection keeps unknown inputs and embedded assets covered', () => {
  const all: ReturnType<typeof checksFor> = ['sdk', 'fmt', 'rust', 'clippy'];
  expect(checksFor(['TASKS.tsv', 'AGENTS.md', 'docs/reference/guide.md'])).toEqual([]);
  expect(checksFor(['tooling/foo.ts', 'packages/host/test/a.ts'])).toEqual(['sdk']);
  expect(checksFor(['crates/loop-core/src/lib.rs'])).toEqual(all.slice(1));
  for (const file of ['contracts/example.wit', 'crates/loop-cli/assets/skills.mjs',
    'docs/public/cli.md', 'new-file', 'README.md.ts']) {
    expect(checksFor([file])).toEqual(all);
  }
  for (const path of ['Cargo.lock', 'Cargo.toml', 'crates/loop-host/Cargo.toml']) {
    expect(checksFor([path])).toEqual(['boundary', 'fmt', 'rust', 'clippy']);
    expect(checksFor([path, 'packages/foo/index.ts'])).toContain('sdk');
  }
  expect(checksFor(['tooling/foo.ts', 'crates/loop-host/tests/b.rs'])).toEqual(all);
});

test('external Rust producers and CI never consume or replace a warm developer result', async () => {
  const root = mkdtempSync(join(tmpdir(), 'loop-override-'));
  try {
    const path = join(root, 'stamp');
    let runs = 0;
    const check = (env: NodeJS.ProcessEnv) =>
      cachedCheck(path, localKey('rust', 'normal', env), false, () => 'sdk', async () => { runs++; });
    expect(await check({})).toBe('passed');
    expect(await check({})).toBe('reused');
    expect(await check({ LOOP_TEST_BINARY: 'other.exe' })).toBe('passed');
    expect(await check({ LOOP_TEST_BINARY: 'other.exe' })).toBe('passed');
    expect(await check({ LOOP_DOCUMENT_ARTIFACT_DIR: 'other' })).toBe('passed');
    expect(await check({ CI: '1' })).toBe('passed');
    expect(await check({})).toBe('reused');
    expect(runs).toBe(5);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('base includes staged removals, worktree edits and untracked paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'loop-base-'));
  function git(...args: string[]) {
    const result = Bun.spawnSync(['git', ...args], { cwd: root });
    expect(result.exitCode).toBe(0);
  }
  try {
    git('init', '--quiet');
    for (const file of ['one', 'two']) writeFileSync(join(root, file), file);
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
        'commit', '-qm', 'base');
    git('mv', 'one', 'new name');
    writeFileSync(join(root, 'two'), 'updated');
    writeFileSync(join(root, '三'), 'new');
    expect(changedFiles(root, 'HEAD')).toEqual(['new name', 'one', 'two', '三']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('only successful checks with identical inputs and intact outputs can be reused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'loop-reuse-'));
  try {
    const source = join(root, 'a'), stamp = join(root, 'stamp');
    const inputs = () => fingerprint(root, ['a', 'b']);
    const outputs = () => builtFiles(root, ['packages/a']);
    let calls = 0;
    const run = (fresh = false) => cachedCheck(stamp, inputs(), fresh, outputs, async () => {
      calls++;
      for (const pkg of ['packages/a', 'crates/loop-cli/host-tools']) {
        const dir = join(root, pkg, 'dist');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'app.js'), 'valid');
      }
    });
    writeFileSync(source, 'old');
    expect(await run()).toBe('passed');
    expect(await run()).toBe('reused');
    expect(calls).toBe(1);
    writeFileSync(source, 'new');
    expect(await run()).toBe('passed');
    writeFileSync(join(root, 'b'), 'added');
    expect(await run()).toBe('passed');
    rmSync(source);
    expect(await run()).toBe('passed');
    writeFileSync(join(root, 'packages/a/dist/app.js'), 'corrupt');
    expect(await run()).toBe('passed');
    rmSync(join(root, 'crates/loop-cli/host-tools/dist/app.js'));
    expect(await run()).toBe('passed');
    writeFileSync(stamp, 'bad');
    expect(await run()).toBe('passed');
    expect(await run(true)).toBe('passed');
    await expect(cachedCheck(stamp, inputs(), true, outputs, async () => { throw Error('broken'); })).rejects.toThrow('broken');
    expect(await run()).toBe('passed');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('package waves honor dependencies and drain running peers before reporting failure', async () => {
  const jobs = [{ name: 'b', allows: ['a'] }, { name: 'a', allows: [] }, { name: 'c', allows: [] }];
  const seen: string[] = [];
  await packageJobs(jobs, async p => { seen.push(p.name); }, 2);
  expect(seen).toEqual(['a', 'c', 'b']);
  seen.length = 0;
  await expect(packageJobs(jobs, async p => {
    if (p.name === 'a') throw Error('stop');
    await Bun.sleep(5);
    seen.push(p.name);
  }, 2)).rejects.toThrow('stop');
  expect(seen).toEqual(['c']);
});

test('individual package checks bind transitive sources, complete dist trees and successful exits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'loop-packages-'));
  const packages = ['base', 'mid', 'leaf', 'other'].map((name, i) => ({
    name, path: 'packages/' + name, allows: [[], ['base'], ['mid'], []][i]!,
  }));
  const write = (file: string, body = 'ok') => writeFileSync(join(root, file), body);
  const calls: string[] = [];
  async function verify(fail = false) {
    calls.length = 0;
    await incrementalPackages(root, packages, async pkg => {
      calls.push(pkg.name);
      if (fail) throw Error('seeded failure');
      write(pkg.path + '/dist/out.js');
    });
    return calls.sort();
  }
  try {
    expect(Bun.spawnSync(['git', 'init', '--quiet'], { cwd: root }).exitCode).toBe(0);
    write('.gitignore', 'target/\nnode_modules/\ndist/\n');
    mkdirSync(join(root, 'node_modules/typescript/bin'), { recursive: true });
    write('node_modules/typescript/bin/tsc', 'console.log("fixture")');
    for (const pkg of packages) {
      mkdirSync(join(root, pkg.path, 'dist'), { recursive: true });
      write(pkg.path + '/src.ts');
    }
    const all = ['base', 'leaf', 'mid', 'other'];
    expect(await verify()).toEqual(all);
    expect(await verify()).toEqual([]);
    write('Cargo.toml', '[dependencies]');
    expect(await verify()).toEqual([]);
    write('packages/leaf/src.ts', 'changed');
    expect(await verify()).toEqual(['leaf']);
    write('packages/base/src.ts', 'changed');
    expect(await verify()).toEqual(['base', 'leaf', 'mid']);
    rmSync(join(root, 'packages/mid/dist/out.js'));
    expect(await verify()).toEqual(['mid']);
    write('packages/other/dist/out.js', 'corrupt');
    await expect(verify(true)).rejects.toThrow('seeded failure');
    write('packages/other/dist/out.js');
    expect(await verify()).toEqual(['other']);
    write('bun.lock', 'changed');
    expect(await verify()).toEqual(all);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30000);
