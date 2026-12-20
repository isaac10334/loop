import { dirname } from 'node:path';
import { workerPins, type CompilerTools } from './pins';
import { supervise, type CompileResult } from './supervise';

export { workerPins, type CompilerTools, type CompileResult };

/**
 * Trusted local rehearsal only. Supply immutable worker-owned absolute paths,
 * never request fields. Returns unvalidated Component candidates, not authority
 * to run or publish them. Diagnostics contain only codes and 1-based positions.
 */
export async function compileWat(source: string, tools: CompilerTools, signal: AbortSignal): Promise<CompileResult> {
  if (signal.aborted) return { code: 'cancelled' };
  if (typeof source !== 'string' || !source.length) return { code: 'malformed' };
  if (source.length > 65536 || Buffer.byteLength(source, 'utf8') > 65536) return { code: 'source-limit' };
  // Reject raw binary pass-through and unpaired surrogates before UTF-8 encoding.
  if (/[\0\ud800-\udfff]/u.test(source)) return { code: 'malformed' };
  try {
    const { wasmtime, parser, driver } = tools;
    await workerPins({ wasmtime, parser, driver }, signal);
    if (signal.aborted) return { code: 'cancelled' };
    const child = Bun.spawn([
      wasmtime, 'run', '-C', 'cache=n', '-O', 'opt-level=0',
      '-S', 'inherit-network=n,inherit-env=n,allow-ip-name-lookup=n,tcp=n,udp=n',
      '-W', 'fuel=10000000,max-memory-size=33554432,timeout=12s,max-memories=1,max-tables=1,max-instances=2',
      '--preload', `tools=${parser}`, driver,
    ], {
      cwd: dirname(wasmtime),
      env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
      stdin: new TextEncoder().encode(source), stdout: 'pipe', stderr: 'pipe',
    });
    return await supervise(child, signal, 20000);
  } catch {
    return { code: signal.aborted ? 'cancelled' : 'dependency' };
  }
}
