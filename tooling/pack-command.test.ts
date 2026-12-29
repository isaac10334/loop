import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packCommand } from './pack-command';

test('only skip the duplicate build hook for complete SDK builds in the same run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-pack-hook-'));
  try {
    const out = join(dir, 'out');
    mkdirSync(out);
    mkdirSync(join(dir, 'dist'));
    const manifest = (extra = {}) => writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'pack-fixture', version: '1.0.0', main: './dist/index.js', types: './dist/index.d.ts',
      files: ['dist'], scripts: { build: 'tsc -p tsconfig.build.json', prepack: 'bun run build', ...extra },
    }));
    manifest();
    const standard = ['bun', 'pm', 'pack', '--destination', out];
    expect(packCommand(dir, out, true)).toEqual(standard);
    for (const ext of ['js', 'd.ts', 'js.map', 'd.ts.map']) writeFileSync(join(dir, 'dist', 'index.' + ext), ext);
    expect(packCommand(dir, out, false)).toEqual(standard);
    for (const hook of ['build', 'prebuild', 'postbuild', 'prepack', 'postpack', 'prepare']) {
      manifest({ [hook]: 'other' });
      expect(packCommand(dir, out, true)).toEqual(standard);
    }
    manifest();
    // This package has no tsconfig. Running its prepack would fail.
    const args = packCommand(dir, out, true);
    expect(args).toEqual([...standard, '--ignore-scripts']);
    const result = Bun.spawnSync(args, { cwd: dir });
    expect(result.exitCode).toBe(0);
    const bytes = await Bun.file(join(out, 'pack-fixture-1.0.0.tgz')).bytes();
    const files = await new Bun.Archive(bytes).files();
    expect(await files.get('package/dist/index.js')?.text()).toBe('js');
    expect(await files.get('package/dist/index.d.ts')?.text()).toBe('d.ts');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
