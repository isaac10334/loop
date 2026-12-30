import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const digest = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
const textContract = digest('loop-shared-workspace-text-v1');
const project = {
  authority: 'studio',
  policy: digest('loop-shared-workspace-label-only-v1'),
  byte_limit: 65536,
  objects: {
    label: { source: 'Original', contract: textContract, requires: {} },
    secret: { source: 'HIDDEN_SOURCE', contract: textContract, requires: {} },
  },
};

function requireValid(condition) {
  if (!condition) throw Error('refused');
}

// Only the trusted host invokes the installed CLI. Never forward its diagnostics,
// snapshots, or full previews to a member.
function run(binary, args, input) {
  const result = spawnSync(binary, ['workspace', ...args], {
    input: JSON.stringify(input), encoding: 'utf8', windowsHide: true,
    timeout: 15000, maxBuffer: 2 * 1024 * 1024,
  });
  let reply;
  try {
    reply = JSON.parse(result.stdout);
  } catch {
    throw Error('refused');
  }
  if (reply?.status === 'stale') throw Error('stale');
  requireValid(result.status === 0 && reply);
  return reply;
}

export function seed(binary, store) {
  run(binary, ['decisions', '--store', store, 'init'], project);
}

function checkProject(snapshot) {
  const { authority, policy, byte_limit, objects } = snapshot;
  requireValid(authority === project.authority && policy === project.policy &&
    byte_limit === project.byte_limit && Object.keys(objects).length === 2 &&
    objects.label && objects.secret && objects.secret.source === project.objects.secret.source &&
    !objects.secret.parent && Object.values(objects).every(object =>
      object.contract === textContract && Object.keys(object.requires).length === 0));
}

// This example authorizes exactly one independent text object. Admission,
// explicit approval and the association of each review with its member belong
// to the calling host. A digest alone does not authorize a decision.
export class Writer {
  constructor(binary, store, object) {
    requireValid(object === 'label');
    this.binary = binary;
    this.store = store;
  }

  #decide(args, input) {
    return run(this.binary, ['decisions', '--store', this.store, ...args], input);
  }

  #current() {
    const state = this.#decide(['show']);
    checkProject(state.snapshot);
    return state;
  }

  read() {
    const { generation: pin, snapshot, epoch } = this.#current();
    return { pin, text: snapshot.objects.label.source, epoch };
  }

  review(pin, text) {
    const { generation, snapshot } = this.#current();
    if (pin !== generation) throw Error('stale');
    requireValid(typeof text === 'string' && Buffer.byteLength(text) <= project.byte_limit);
    const { proposal } = run(this.binary, ['selection'], {
      format: 'loop-object-selection-v1', snapshot,
      operation: { op: 'propose', object: 'label', source: text },
    });
    // Evidence records only the scope and exact replacement checked here.
    const evidence = digest(JSON.stringify(['independent-label-v1', pin, text]));
    const result = this.#decide(['review', '--evidence', evidence],
      { op: 'preview', proposals: [proposal] });
    requireValid(result.base === pin && result.preview.candidate.objects.label.source === text);
    return result.review;
  }

  accept(review, request) {
    requireValid(typeof review === 'string' && /^sha256:[0-9a-f]{64}$/.test(review) &&
      typeof request === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(request));
    const { operation, preview } = this.#decide(['show-review', '--review', review]);
    checkProject(preview.candidate);
    requireValid(operation.op === 'preview' && operation.proposals.length === 1 &&
      operation.proposals[0].object === 'label');
    // Let the writer reconcile an uncertain result even if the head has moved.
    const receipt = this.#decide(['accept', '--review', review, '--request', request]);
    requireValid(receipt.status === 'accepted' && receipt.generation === preview.generation);
    return receipt.generation;
  }
}
