export type CompileResult =
  | { bytes: Uint8Array }
  | { code: 'cancelled' | 'timeout' | 'dependency' | 'malformed' | 'source-limit' | 'output-limit' | 'resource-limit'; line?: number; column?: number };

type Child = Pick<Bun.Subprocess<'ignore', 'pipe', 'pipe'>, 'stdout' | 'stderr' | 'exited' | 'exitCode' | 'kill'>;
const wireLimit = 128 * 1024;
const component = [0, 97, 115, 109, 13, 0, 1, 0];

function decode(exit: number, bytes: Uint8Array, diagnostic: Uint8Array): CompileResult {
  if (exit === 0 && !diagnostic.length) {
    return component.every((value, i) => bytes[i] === value) ? { bytes } : { code: 'malformed' };
  }
  // The bridge exits 2 for parser errors. Never forward a snippet or match
  // coordinates supplied by source text inside a snippet.
  const prefix = new TextDecoder().decode(diagnostic);
  if (exit === 2 && !bytes.length) {
    const match = /^Error \{ kind: Wast\(Error \{ inner: ErrorInner \{ text: Some\(Text \{ line: (\d{1,5}), col: (\d{1,5}),/.exec(prefix);
    const line = Number(match?.[1]), column = Number(match?.[2]);
    if (line <= 65536 && column <= 65536) {
      return { code: 'malformed', line: line + 1, column: column + 1 };
    }
    return { code: 'malformed' };
  }
  if (exit === 3) return { code: prefix.startsWith('Error: timed out after deadline') ? 'timeout' : 'resource-limit' };
  return { code: 'dependency' };
}

/** Own a single non-spawning Wasmtime process through exit and both pipe closures. */
export async function supervise(child: Child, signal: AbortSignal, wallMs: number): Promise<CompileResult> {
  let stopped: CompileResult | undefined;
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  let failedCleanup!: () => void;
  const cleanup = new Promise<CompileResult>(resolve => {
    failedCleanup = () => resolve({ code: 'dependency' });
  });
  function stop(code: 'timeout' | 'cancelled' | 'output-limit' | 'dependency') {
    if (stopped) return;
    stopped = { code };
    cleanupTimer = setTimeout(failedCleanup, 2000);
    try {
      if (child.exitCode === null) child.kill('SIGKILL');
    } catch {
      // A concurrent exit is harmless; no exit by the cleanup fence is not.
    }
  }
  async function drain(stream: ReadableStream<Uint8Array>, retain: number) {
    const data = new Uint8Array(retain);
    let n = 0;
    try {
      for await (const chunk of stream) {
        if (n + chunk.length > wireLimit) {
          stop('output-limit');
          break;
        }
        if (n < retain) data.set(chunk.subarray(0, retain - n), n);
        n += chunk.length;
      }
    } catch {
      stop('dependency');
    }
    return data.slice(0, n);
  }
  const abort = () => stop('cancelled');
  const deadline = performance.now() + wallMs;
  const timeout = setTimeout(() => stop('timeout'), wallMs);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    const joined = Promise.all([
      child.exited.catch(() => { stop('dependency'); return -1; }),
      drain(child.stdout, wireLimit),
      drain(child.stderr, 1024),
    ]).then(([exit, out, err]): CompileResult => {
      if (stopped) return stopped;
      // A congested event loop may deliver the exit before an overdue timer.
      if (performance.now() >= deadline) return { code: 'timeout' };
      return decode(exit, out, err);
    });
    return await Promise.race([joined, cleanup]);
  } finally {
    clearTimeout(timeout);
    clearTimeout(cleanupTimer);
    signal.removeEventListener('abort', abort);
  }
}
