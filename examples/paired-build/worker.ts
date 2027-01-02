import { execFile } from 'node:child_process';
import { Runs, type Lease } from '../run-recovery/runs.js';
import { source, artifactDigest } from './profile.js';

// One private journal per owner and reviewed project. The caller never
// supplies a command, a pathname, a scope or an expected output.
const scope = { account: 'owner', project: 'answer', environment: 'desktop' };
const request = { ...scope, source, recipe: 'wat-v1' as const, key: 'wasm-tools-1.263.0-' + artifactDigest };

function invoke(executable: string, action: '--version' | 'parse') {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(executable, [action], {
      encoding: 'buffer', env: {}, timeout: 1000, maxBuffer: 4096, windowsHide: true,
    }, (error, stdout) => error ? reject(Error('compiler unavailable')) : resolve(stdout));
    child.stdin!.on('error', () => reject(Error('compiler input failed')));
    child.stdin!.end(action === 'parse' ? source : '');
  });
}

export class Builder {
  private readonly runs: Runs;

  constructor(path: string, private readonly now: () => number = Date.now) {
    this.runs = new Runs(path, now, { source, artifactDigest });
  }

  current() {
    return this.runs.find(scope, request.key);
  }

  submit() {
    return this.runs.submit(request);
  }

  inspect(id: string): { status: string; bytes?: Uint8Array; usage: number } {
    const { request: saved, status, result, usage } = this.runs.inspect(scope, id);
    if (saved.recipe !== request.recipe || saved.key !== request.key || saved.source !== source)
      throw Error('run unavailable');
    return result ? { status, bytes: result, usage } : { status, usage };
  }

  progress(id: string) {
    const { attempts, limits, status, usage } = this.runs.inspect(scope, id);
    return {
      id, status, usage, observed: this.now(), attempts: attempts.length, maxAttempts: limits.maxAttempts,
      expires: status === 'running' ? attempts.at(-1)?.expires : undefined,
      deadline: attempts.length ? attempts[0].started + limits.maxRunMs : undefined,
    };
  }

  // Claim synchronously so the controller only acknowledges admitted attempts.
  work(id: string) {
    this.inspect(id);
    const executable = Bun.which('wasm-tools');
    if (!executable) throw Error('wasm-tools required');
    const lease = this.runs.claim(id, 'desktop');
    return this.compile(executable, lease);
  }

  private async compile(executable: string, lease: Lease) {
    if ((await invoke(executable, '--version')).toString().trim() !== 'wasm-tools 1.263.0')
      throw Error('wrong compiler version');
    this.runs.heartbeat(lease);
    const bytes = await invoke(executable, 'parse');
    this.runs.upload(lease, bytes);
    this.runs.complete(lease);
  }

  cancel(id: string) {
    this.inspect(id);
    this.runs.cancel(scope, id);
  }

  close() {
    this.runs.close();
  }
}
