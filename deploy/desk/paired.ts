// Only the reviewed public job can cross this handoff. No file or remote peer input.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execution } from '../../examples/paired-build/owner';
import { peer } from '../../examples/paired-build/peer';
import { artifactDigest } from '../../examples/paired-build/profile';
import { Builder } from '../../examples/paired-build/worker';

const [, , consent, output] = process.argv;
if (process.argv.length !== 4 || consent !== '--approve-local-answer' || !output) {
  throw Error('Review the public answer job and supply --approve-local-answer NEW_COMPONENT_FILE');
}
const compiler = Bun.which('wasm-tools');
assert(compiler);
const builder = new Builder(':memory:');
const owner = execution(builder);
async function pairedBytes() {
  try {
    const client = await peer('direct', owner.receive);
    const session = await client.connect((await owner.pair('direct', client.pin)).pin);
    const id = await session.submit();
    let result = await session.inspect(id);
    for (let i = 0; i < 100 && result.status === 'running'; i++) {
      await Bun.sleep(20);
      result = await session.inspect(id);
    }
    assert.deepEqual(result, { status: 'succeeded', usage: 1, digest: artifactDigest, answer: 42, bytes: 39 });
    const bytes = builder.inspect(id).bytes!;
    assert.equal(createHash('sha256').update(bytes).digest('hex'), artifactDigest);
    return bytes;
  } finally { await owner.close(); }
}

const bytes = await pairedBytes();
const root = mkdtempSync(join(tmpdir(), 'paired-component-'));
try {
  const tool = (...args: string[]) => execFileSync(compiler, args, {
    cwd: root, env: {}, timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(tool('--version').toString().trim(), 'wasm-tools 1.263.0');
  writeFileSync(join(root, 'answer.wasm'), bytes);
  writeFileSync(join(root, 'answer.wit'), 'package example:paired@1.0.0; world calculator { export answer: func() -> u32; }');
  tool('component', 'embed', 'answer.wit', 'answer.wasm', '-o', 'typed.wasm');
  tool('component', 'new', 'typed.wasm', '-o', 'result.wasm');
  tool('validate', 'result.wasm');
  assert.match(tool('component', 'wit', 'result.wasm').toString(), /export answer: func\(\) -> u32;/);
  tool('component', 'unbundle', '--threshold', '0', '--module-dir', '.', 'result.wasm', '-o', 'imports.wasm');
  const modules = readdirSync(root).filter(name => name.startsWith('unbundled-module'));
  assert.equal(modules.length, 1);
  assert.deepEqual(tool('strip', modules[0]), Buffer.from(bytes));
  const component = readFileSync(join(root, 'result.wasm'));
  writeFileSync(output, component, { flag: 'wx', mode: 0o600 });
  console.log('Paired answer 42, one accepted build, 39 verified core bytes. Component SHA-256',
    createHash('sha256').update(component).digest('hex'));
} finally { rmSync(root, { recursive: true }); }
