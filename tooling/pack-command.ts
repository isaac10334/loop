import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Only the enclosing verify run can attest that it just built every package. */
export function packCommand(cwd: string, destination: string, alreadyBuilt: boolean): string[] {
  const args = ['bun', 'pm', 'pack', '--destination', destination];
  if (!alreadyBuilt) return args;
  const { scripts, main, types } = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  if (scripts?.prepack !== 'bun run build' || scripts.build !== 'tsc -p tsconfig.build.json' ||
      Object.keys(scripts).some(key => key !== 'prepack' && /^(pre|post)/i.test(key)) ||
      main !== './dist/index.js' || types !== './dist/index.d.ts') return args;
  for (const path of [main, types, main + '.map', types + '.map']) {
    if (!statSync(join(cwd, path), { throwIfNoEntry: false })?.isFile()) return args;
  }
  return [...args, '--ignore-scripts'];
}
