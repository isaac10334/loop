import type { Route } from './profile';
import type { Builder } from './worker';

type Progress = ReturnType<Builder['progress']>;
type Result = { status: string; usage: number };

// Use the journal clock. Expiry alone does not rewrite the durable run status.
function outcome(run: Result | Progress) {
  switch (run.status) {
    case 'succeeded': return ['Build accepted', 'Keep the run ID private. Fresh pairing codes can recover this result without another build.'];
    case 'cancelled': return ['Run cancelled', 'This run is final. Pairing again cannot restart it. Keep the journal for review.'];
    case 'failed': return ['Run failed', 'This run is final. Keep the journal and review the failure with the owner.'];
    case 'queued': return ['Waiting for a worker', 'Check the desktop worker. Keep this run and do not submit again.'];
    case 'running':
      if (!('attempts' in run))
        return ['No final result reported', 'Check the lease and deadline on the desktop. Inspect this run again without resubmitting.'];
      if (run.deadline !== undefined && run.observed >= run.deadline)
        return ['Run deadline reached', 'The worker can no longer finish this run. Keep the journal and check the worker. Do not submit again.'];
      if (run.expires !== undefined && run.observed >= run.expires) {
        if (run.attempts >= run.maxAttempts)
          return ['Attempt limit reached', 'The last lease expired. No retries remain. Keep the journal for review.'];
        const remaining = run.deadline === undefined ? '' :
          'At the last check, ' + Math.ceil((run.deadline - run.observed) / 1000) + ' s remained. ';
        return ['Worker lease expired', remaining + 'Do not submit again. Only the owner can retry before the deadline. ' +
          'Stop the guide, open the same journal in the owner console, check status and pair again before retry.'];
      }
      return ['Build in progress', 'Wait for this run. If updates stop, check the lease on the desktop.'];
    default: return ['Run unavailable', 'Check the original desktop journal before taking any action.'];
  }
}

// Deliberately reconstruct the copyable text. Never serialize a session, wire
// receipt, error, transport path or journal record.
export function report(run: Result | Progress, route: Route, network: boolean) {
  const [title, advice] = outcome(run);
  const lines = [
    (network ? 'Paired' : 'Loopback') + ' · ' + (route === 'relay' ? 'Browser relay' : 'Native direct') + ' mode',
    title,
  ];
  if ('attempts' in run) {
    const count = (n: number) => Number.isSafeInteger(n) && n >= 0 ? String(n) : 'unknown';
    lines.push('Attempts ' + count(run.attempts) + ' of ' + count(run.maxAttempts));
  }
  lines.push('Accepted builds ' + (run.usage === 1 ? '1' : run.usage === 0 ? '0' : 'unknown') + ' · No build fee');
  return { title, advice, summary: lines.join('\n') };
}
