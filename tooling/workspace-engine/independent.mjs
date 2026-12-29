// Standalone consumer of the preview WIT via Wasmtime 33's WAVE interface.
// The proof uses small public vectors only. --invoke is visible in argv and
// subject to platform command-line length limits.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function quote(value) {
  assert.equal(typeof value, 'string');
  return '"' + value.replace(/["\\\x00-\x1f\x7f]/g, c =>
    c === '"' || c === '\\' ? '\\' + c : '\\u{' + c.codePointAt(0).toString(16) + '}') + '"';
}

function preview(q) {
  return 'preview({' + [
    'selection:' + quote(q.selection), 'revision:' + quote(q.revision),
    'catalog:' + quote(q.catalog), 'catalog-revision:' + quote(q.catalogRevision),
    'task:' + quote(q.task), 'profiles:[' + q.profiles.map(quote).join(',') + ']',
    'graph:' + quote(q.graph), 'graph-revision:' + quote(q.graphRevision),
  ].join(',') + '})';
}

// Read exactly the reply variant. WAVE strings can contain escaped quotes,
// apostrophes and Unicode scalar escapes that JSON.parse does not accept.
function reply(output) {
  const refusal = /^refused\(([a-z-]+)\)$/.exec(output);
  if (refusal) return { tag: 'refused', val: refusal[1] };
  const val = {};
  let offset = 0;
  for (const field of ['plan', 'view', 'inputs', 'fingerprint']) {
    const prefix = (offset ? ', ' : 'planned({') + field + ': "';
    assert.ok(output.startsWith(prefix, offset), 'Invalid preview receipt at ' + field);
    offset += prefix.length;
    const token = /[^"\\]+|\\u\{([0-9a-fA-F]{1,6})\}|\\(["'\\nrt])|"/y;
    token.lastIndex = offset;
    let value = '';
    for (;;) {
      const part = token.exec(output);
      assert.ok(part, 'Invalid WAVE string');
      if (part[0] === '"') break;
      if (part[1]) value += String.fromCodePoint(parseInt(part[1], 16));
      else if (part[2]) value += ({ n: '\n', r: '\r', t: '\t' })[part[2]] ?? part[2];
      else value += part[0];
    }
    val[field] = value;
    offset = token.lastIndex;
  }
  assert.equal(output.slice(offset), '})');
  return { tag: 'planned', val };
}

export function proveIndependent({ bytes, sha256, queries, directory, denied }) {
  mkdirSync(directory, { recursive: true });
  const cwd = mkdtempSync(join(directory, 'independent-'));
  // Each synchronous call waits for its own process to exit, disposing the
  // instance and store even on a trap. The guest gets no WASI implementations.
  function run(file, invocation, fuel = 250_000_000) {
    const limits = 'max-memory-size=67108864,max-memories=1,max-tables=8,max-table-elements=8192,max-instances=16';
    const result = spawnSync('wasmtime', [
      'run', '-S', 'cli=n', '-W', limits + ',timeout=5s,fuel=' + fuel, '--invoke', invocation, file,
    ], { cwd, encoding: 'utf8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    if (result.error) throw result.error;
    assert.equal(result.signal, null);
    return result;
  }
  function rejects(result, reason) {
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, reason);
  }
  try {
    const file = join(cwd, 'preview.wasm');
    writeFileSync(file, bytes, { flag: 'wx' });
    assert.equal('sha256:' + createHash('sha256').update(readFileSync(file)).digest('hex'), sha256);
    writeFileSync(join(cwd, 'denied.wasm'), denied, { flag: 'wx' });
    writeFileSync(join(cwd, 'malformed.wasm'), bytes.subarray(0, 4), { flag: 'wx' });
    const first = preview(queries[0]);
    rejects(run('denied.wasm', 'invoke-v1([1])'), /imports function .clock.*not found in the linker/);
    rejects(run('malformed.wasm', first), /unexpected end-of-file/);
    rejects(run(file, first, 1), /all fuel consumed/);
    const call = query => {
      const result = run(file, preview(query));
      assert.equal(result.status, 0, result.stderr);
      return reply(result.stdout.trim());
    };
    const replies = queries.map(call);
    assert.equal(replies[0].tag, 'planned');
    assert.deepEqual(call(queries[0]), replies[0], 'Fresh process disagrees after replay');
    return replies;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
