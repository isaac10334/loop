import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { fieldDigest, frame, intent } from './bridge.js';
import { MAX_EDITS } from './basin.js';
import { connect, type Ticket } from './client.js';
import { submit, identify, recoveryCode, refused } from './recovery.js';
import type { Head, Operation, Receipt } from './ledger.js';

export type Evidence = {
  revision: number;
  stateDigest: string;
  meshSha256: string;
  descriptorBytes: number;
  drawCount: number;
  cpuFrameUs: number;
};
export async function follow(
  ticket: Ticket,
  cli: string,
  project: string,
  signal: AbortSignal,
  hooks: {
    shot?: string;
    presented?: (data: Evidence) => void;
    committed?: (result: Receipt) => void;
    control?: (head: Head) => number | undefined;
    submitting?: (op: Operation) => void;
  } = {},
  ports: { connect?: typeof connect; spawn?: typeof spawn } = {},
) {
  const service = await (ports.connect ?? connect)(ticket, signal);
  signal.throwIfAborted();
  const child = (ports.spawn ?? spawn)(
    cli,
    [
      'run',
      '.',
      '--scope',
      'basin',
      '--offline',
      '--replica-stdio',
      '--json',
      ...(hooks.shot ? ['--screenshot', hooks.shot] : []),
    ],
    { cwd: project, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true },
  );
  let open = true,
    task: Promise<void> | undefined,
    target: Head | undefined,
    displayed = -1,
    due = 0;
  let pending: Operation | undefined,
    dispatched = false;
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => {
      open = false;
      resolve(code);
    });
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const send = (msg: unknown) => {
    if (open && !child.stdin.destroyed && !child.stdin.writableEnded)
      child.stdin.write(JSON.stringify(msg) + '\n');
  };
  let fault: unknown;
  let closing: ReturnType<typeof setTimeout> | undefined,
    complete = false;
  const finish = () => {
    if (closing !== undefined || !open) return;
    closing = setTimeout(() => {
      if (open) {
        fault ??= new Error('E_NATIVE_SHUTDOWN');
        child.kill();
      }
    }, 4000);
    child.stdin.end();
  };
  const failed = (error: unknown) => {
    fault ??= error;
    finish();
  };
  child.stdin.on('error', failed);
  function publish(head: Head) {
    // A new input could have arrived while read() was in flight. Resolve
    // against its displayed base before publishing a newer control target.
    if (pending || target || head.revision <= displayed || closing !== undefined) return;
    target = head;
    due = performance.now() + (displayed < 0 ? 60_000 : 10_000);
    send(frame(head));
  }
  if (signal.aborted) finish();
  else signal.addEventListener('abort', finish, { once: true });
  const receive = (async () => {
    for await (const text of lines) {
      const msg = JSON.parse(text);
      if (msg.event === 'intent') {
        if (service.role === 'watch' || pending || msg.base !== displayed || target) continue;
        // No next revision exists. Never dispatch an edit whose outcome
        // could not be represented by a valid recovery marker.
        if (displayed >= MAX_EDITS) throw new Error('E_CAPACITY');
        pending = {
          id: crypto.randomUUID().replaceAll('-', ''),
          base: displayed,
          rules: service.initial.rules,
          action: intent(msg.payload),
        };
        hooks.submitting?.(pending);
      } else if (msg.event === 'presented' && msg.kind === 'snapshot') {
        const head = target;
        if (
          !head ||
          head.revision !== msg.revision ||
          msg.payloadSha256 !==
            createHash('sha256')
              .update(Uint8Array.from(frame(head).payload))
              .digest('hex') ||
          msg.scene.meshSha256 !== fieldDigest(head.state) ||
          msg.scene.pages !== 64 ||
          msg.upload.drawCount !== 64
        )
          throw new Error('E_NATIVE_DIVERGED');
        target = undefined;
        displayed = head.revision;
        hooks.presented?.({
          revision: displayed,
          stateDigest: head.digest,
          meshSha256: msg.scene.meshSha256,
          descriptorBytes: msg.upload.field.descriptorBytes,
          drawCount: msg.upload.drawCount,
          cpuFrameUs: msg.cpuFrameUs,
        });
        const key = hooks.control?.(head);
        if (key && closing === undefined)
          send({
            kind: 'input',
            base: displayed,
            input: { held: key, pressed: key, dx: 0, dy: 0, elapsedMs: 8 },
          });
      } else if (msg.mode === 'native') {
        complete = !!msg.stopReceipt && (!hooks.shot || msg.screenshotCaptured === true);
      }
    }
  })().catch(failed);
  publish(service.initial);
  let beat = performance.now();
  async function sync() {
    if (pending) {
      const request = pending;
      dispatched = true;
      try {
        const receipt = await submit(service, request);
        if (
          receipt.world !== service.initial.world ||
          receipt.principal !== service.role ||
          receipt.generation < 1 ||
          receipt.generation > service.initial.generation
        )
          throw Error('E_RECEIPT');
        pending = undefined;
        dispatched = false;
        hooks.committed?.(receipt);
      } catch (e) {
        if (!refused(e)) throw e;
        pending = undefined;
        dispatched = false;
        if (!(e instanceof Error) || !['E_STALE', 'E_BAD_REQUEST'].includes(e.message)) throw e;
      }
    }
    // A pending presentation must not delay a revocation/fence check.
    const head = await service.read();
    if (target && performance.now() >= due) throw new Error('E_NATIVE_STALL');
    if (!signal.aborted && open) {
      publish(head);
      if (performance.now() - beat > 2000) {
        send({ kind: 'ping' });
        beat = performance.now();
      }
    }
  }
  const interval = setInterval(() => {
    if (task || !open || signal.aborted || fault) return;
    task = sync()
      .catch((e) => {
        if (pending || !signal.aborted) failed(e);
      })
      .finally(() => {
        task = undefined;
      });
  }, 100);
  try {
    const code = await exit;
    clearInterval(interval);
    await Promise.all([receive, task]);
    if (pending && dispatched)
      throw new Error(
        `Outcome unknown for ${recoveryCode(await identify(pending), service.initial.world, service.role)}. Reconcile with this seat first.`,
      );
    if (fault) throw fault;
    if (pending) throw Error('E_NATIVE_UNSENT: queued edit was not submitted');
    if (code !== 0 || displayed < 0 || !complete) throw new Error('E_NATIVE_EXIT');
    return displayed;
  } finally {
    clearTimeout(closing);
    clearInterval(interval);
    signal.removeEventListener('abort', finish);
    lines.close();
    if (open) child.kill();
    await task;
  }
}
