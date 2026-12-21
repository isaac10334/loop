/** Decode source-free CLI reports. This checks shape, never provenance or freshness. */
type Row = Record<string, unknown>;
export const reportLimit = 256 * 1024;
function check(value: unknown): asserts value {
  if (!value) throw new Error('Invalid workspace report');
}
function record(input: unknown, fields?: string[]): Row {
  check(input && typeof input === 'object' && !Array.isArray(input));
  if (fields) check(Object.keys(input).length === fields.length && fields.every(k => Object.hasOwn(input, k)));
  return input as Row;
}
function key(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(value);
}
function digest(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
}
function keys(value: unknown, limit: number): string[] {
  check(Array.isArray(value) && value.length <= limit && value.every(key) && new Set(value).size === value.length);
  return value;
}

type Preview = { mask: number; selection: string; generation: string; bytes: number; affected: string[] };
type Proposal = { object: string; id: string };
function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function choiceOption(row: Row, mask: number, selected: Proposal[], limit: number): Preview | string {
  const objects = new Set(selected.map(p => p.object));
  const collision = objects.size !== selected.length;
  if (!Object.hasOwn(row, 'finding')) {
    record(row, ['mask', 'selection', 'generation', 'bytes', 'affected']);
    check(!collision && digest(row.selection) && digest(row.generation) && count(row.bytes) && row.bytes <= limit);
    const affected = keys(row.affected, 256);
    check(selected.every(p => affected.includes(p.object)));
    return { mask, selection: row.selection, generation: row.generation, bytes: row.bytes, affected };
  }
  record(row, ['mask', 'finding']);
  const f = record(row.finding);
  if (f.reason === 'budget') {
    record(f, ['reason', 'bytes', 'limit']);
    check(!collision && count(f.bytes) && f.bytes > limit && f.limit === limit);
    return `Budget exceeded: ${f.bytes} bytes required, limit ${limit}.`;
  }
  const writes = (id: unknown) => selected.some(p => p.id === id && p.object === f.object);
  if (f.reason === 'collision') {
    record(f, ['reason', 'object', 'first', 'second']);
    check(f.first !== f.second && writes(f.first) && writes(f.second));
    return `Collision: ${f.first} and ${f.second} both write ${f.object}.`;
  }
  record(f, ['reason', 'object', 'writer', 'reader']);
  check(!collision && f.reason === 'hazard' && writes(f.writer) && f.writer !== f.reader && selected.some(p => p.id === f.reader));
  return `Hazard: ${f.writer} writes ${f.object}, which ${f.reader} reads.`;
}

function choices(data: Row) {
  record(data, ['status', 'base', 'set', 'limit', 'proposals', 'options']);
  check(digest(data.base) && digest(data.set) && count(data.limit) && data.limit <= 0xffffffff);
  check(Array.isArray(data.proposals) && data.proposals.length >= 1 && data.proposals.length <= 3);
  const proposals = data.proposals.map(raw => {
    const p = record(raw, ['object', 'id']);
    check(key(p.object) && digest(p.id));
    return { object: p.object, id: p.id };
  });
  check(new Set(proposals.map(p => p.id)).size === proposals.length);
  const last = (1 << proposals.length) - 1;
  check(Array.isArray(data.options) && data.options.length === last);
  const options = new Map<number, Preview | string>();
  const selections = new Set<string>();
  for (const raw of data.options) {
    const row = record(raw);
    const mask = row.mask;
    check(count(mask) && mask >= 1 && mask <= last && !options.has(mask));
    const selected = proposals.filter((_, index) => mask & (1 << index));
    const option = choiceOption(row, mask, selected, data.limit);
    if (typeof option !== 'string') {
      check(!selections.has(option.selection) && option.generation !== data.base);
      selections.add(option.selection);
    }
    options.set(mask, option);
  }
  return { kind: 'choices' as const, base: data.base, set: data.set, limit: data.limit, proposals, options };
}

function comparison(data: Row) {
  record(data, ['status', 'from', 'to', 'changes', 'affected', 'global', 'before_via', 'after_via']);
  check(digest(data.from) && digest(data.to));
  const global = keys(data.global, 3);
  check(global.every(k => ['authority', 'policy', 'byte_limit'].includes(k)));
  const affected = new Set(keys(data.affected, 512));
  const changes = new Map<string, string[]>();
  for (const [name, entry] of Object.entries(record(data.changes))) {
    const fields = keys(entry, 4);
    check(affected.has(name) && fields.length && fields.every(field =>
      ['source', 'parent', 'contract', 'requires'].includes(field) ||
      (fields.length === 1 && ['added', 'removed'].includes(field))));
    changes.set(name, fields);
  }
  check((data.from === data.to) === !affected.size && (!global.length || affected.size));
  function routes(raw: unknown, impossible: string) {
    const via = new Map<string, string>();
    for (const [name, next] of Object.entries(record(raw))) {
      check(!changes.has(name) && affected.has(name) && key(next) && affected.has(next));
      via.set(name, next);
    }
    for (const name of via.keys()) {
      let node = name;
      for (let hops = 0; via.has(node); hops++) {
        check(hops < 255);
        node = via.get(node)!;
      }
      check(changes.has(node) && !changes.get(node)!.includes(impossible));
    }
    return via;
  }
  const before = routes(data.before_via, 'added');
  const after = routes(data.after_via, 'removed');
  for (const name of affected) check(global.length || changes.has(name) || before.has(name) || after.has(name));
  return { kind: 'comparison' as const, from: data.from, to: data.to, global, affected, changes, before, after };
}

const reasons = {
  target_head: ['git', 'accepted', 'Target commit observed.'],
  base_head: ['git', 'pending', 'Still at the base commit. Inspect the original request.'],
  different_head: ['git', 'rejected', 'Another commit is current. Compare before retrying.'],
  wrong_authority: ['store', 'unknown', 'Check the store mapping.'],
  request_conflict: ['store', 'rejected', 'Request belongs to another review. Inspect the receipt.'],
  decision_refused: ['store', 'rejected', 'Stale or revoked decision. Start a new review.'],
  candidate_mismatch: ['store', 'rejected', 'Check the candidate generation against the saved review.'],
  review_obsolete: ['store', 'rejected', 'Review no longer current. Review the new head.'],
  no_decision: ['store', 'pending', 'No decision recorded. Check the original request.'],
  receipt_and_head: ['store', 'accepted', 'Receipt and head matched.'],
  head_advanced: ['store', 'rejected', 'Head advanced after acceptance. Compare generations.'],
  unavailable_or_invalid: ['either', 'unknown', 'Restore access and check record integrity.'],
} as const;
function observation(name: string, raw: unknown, type: 'git' | 'store') {
  const row = record(raw);
  check(key(name) && key(row.reason) && Object.hasOwn(reasons, row.reason));
  const [scope, status, advice] = reasons[row.reason as keyof typeof reasons];
  check((scope === type || scope === 'either') && row.status === status);
  record(row, status === 'unknown' ? ['status', 'reason'] : ['status', 'reason', 'observed']);
  const pin = row.observed;
  if (status !== 'unknown') check(type === 'git'
    ? typeof pin === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(pin) && !/^0+$/.test(pin)
    : digest(pin));
  return { name, type, status, advice, pin: typeof pin === 'string' ? pin : undefined };
}
function delivery(data: Row) {
  record(data, ['plan', 'confirmed', 'git', 'stores']);
  check(digest(data.plan));
  const stores = Object.entries(record(data.stores));
  check(stores.length && stores.length <= 16);
  const rows = [observation('Git', data.git, 'git'), ...stores.map(([name, row]) => observation(name, row, 'store'))];
  const confirmed = rows.every(row => row.status === 'accepted');
  check(confirmed === data.confirmed);
  return { kind: 'delivery' as const, plan: data.plan, confirmed, rows };
}

export async function openReport(file: Blob) {
  check(file.size <= reportLimit);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
  // CLI strings are plain ASCII identifiers, pins and enum tags. No escapes,
  // braces or spaces inside them. Reject duplicate keys before using JSON.parse.
  const stack: Set<string>[] = [];
  for (const [token, word, number] of text.matchAll(/"([^"\\]*)"\s*:?|[{}\\"]|(-?[0-9][0-9.eE+-]*)/g)) {
    // Reject fractions and exponents before JSON.parse can round them to integers.
    if (number) check(/^[0-9]+$/.test(number));
    else if (token === '{') { check(stack.length < 4); stack.push(new Set()); }
    else if (token === '}') check(stack.pop());
    else {
      check(word && /^[a-zA-Z0-9_:-]+$/.test(word));
      if (token.endsWith(':')) {
        const fields = stack.at(-1);
        check(fields && !fields.has(word));
        fields.add(word);
      }
    }
  }
  const data = record(JSON.parse(text));
  if (data.status === 'choices') return choices(data);
  return data.status === 'comparison' ? comparison(data) : delivery(data);
}
