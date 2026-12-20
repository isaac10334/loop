/** Scaffold only. Building and tool approval remain a separate explicit step. */
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, constants } from 'node:fs';
import { join, resolve } from 'node:path';

const [, , binary, folder, ...extra] = process.argv;
if (!binary || !folder || extra.length) throw Error('usage: bun prepare.ts path-to-loop new-empty-directory');
const cli = resolve(binary),
  root = resolve(folder);
if (!existsSync(cli) || existsSync(root))
  throw Error('Supply an existing CLI file and a new output directory.');
mkdirSync(root);
const result = Bun.spawnSync([cli, 'create', 'world', '--language', 'rust', '--template', 'game', '--yes'], {
  cwd: root,
  stdin: 'ignore',
  stdout: 'inherit',
  stderr: 'inherit',
});
if (result.exitCode !== 0) throw Error('Game scaffold failed. Use a new directory to retry.');
const project = join(root, 'world'),
  manifest = join(project, 'loop.toml');
const text = readFileSync(manifest, 'utf8');
const contract = readFileSync(join(project, 'component', 'wit', 'game.wit'), 'utf8');
if (text.split('game/game-app@').length !== 2 || !contract.includes('world linked-field {'))
  throw Error('This CLI does not provide the linked-field world.');
writeFileSync(manifest, text.replace('game/game-app@', 'game/linked-field@'));
for (const file of ['lib.rs', 'cpu_mesh.rs', 'tests.rs']) {
  // Replace only the just-generated example entry point, not caller work.
  copyFileSync(
    join(import.meta.dir, 'guest', file),
    join(project, 'component', 'src', file),
    file === 'lib.rs' ? 0 : constants.COPYFILE_EXCL,
  );
}
writeFileSync(join(project, 'empty.json'), '[]', { flag: 'wx' });
console.log('Created world. Review the project and tool requirements before approving a local build.');
