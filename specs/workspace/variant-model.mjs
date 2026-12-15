// Executable example only: fixed catalog, integer costs, no I/O or real grants.
import assert from 'node:assert/strict';

const catalog = new Map([
  ['G', ['grid', 4]], ['L', ['labels', 4]], ['S', ['shadows', 4]],
  ['cheap', ['shadows', 2]], ['caption', ['caption', 1, 'L']],
]);
const base = { limit: 10, epoch: 1, pins: {} };
const normalize = ids => [...new Set(ids)].sort();

function preview(state, ids) {
  const selected = normalize(ids);
  const pins = { ...state.pins };
  for (const id of selected) {
    if (!catalog.has(id)) return { status: 'incomplete', id };
    const [object, cost, requires] = catalog.get(id);
    if (requires && !selected.includes(requires)) return { status: 'missing', requires };
    // Every fixture operation expects the key to be absent in the base.
    if (Object.hasOwn(pins, object)) return { status: 'overlap', object };
    pins[object] = cost;
  }
  const total = Object.values(pins).reduce((a, b) => a + b, 0);
  return total > state.limit ? { status: 'budget', total, limit: state.limit }
    : { status: 'candidate', pins, total };
}

// One synchronous writer. The key is already scoped to a single principal.
function writer(initial) {
  let current = initial;
  const decisions = new Map();
  return {
    state: () => current,
    submit(key, epoch, ids) {
      const payload = JSON.stringify([epoch, normalize(ids)]);
      const prior = decisions.get(key);
      if (prior) return prior.payload === payload ? prior.result : 'key-reuse';
      const candidate = preview(current, ids);
      let result = candidate.status;
      if (epoch !== current.epoch) result = 'fenced';
      else if (result === 'candidate') {
        current = { ...current, pins: candidate.pins };
        result = 'committed';
      }
      decisions.set(key, { payload, result });
      return result;
    },
  };
}

for (const a of 'GLS') for (const b of 'GLS') if (a !== b) {
  const c = [...'GLS'].find(id => id !== a && id !== b);
  assert.equal(preview(base, [a]).total, 4);
  assert.deepEqual(preview(base, [a, b, a]), preview(base, [b, a]));
  assert.equal(preview(base, [a, b]).status, 'candidate');
  assert.deepEqual(preview(base, [a, b, c]), { status: 'budget', total: 12, limit: 10 });
}
assert.equal(preview(base, ['caption']).status, 'missing');
assert.equal(preview(base, ['caption', 'L']).status, 'candidate');
assert.equal(preview(base, ['S', 'cheap']).status, 'overlap');
assert.equal(preview(base, ['unknown']).status, 'incomplete');
const repaired = ['G', 'L', 'cheap'];
assert.equal(preview(base, repaired).total, 10);
const changed = writer({ ...base, limit: 9 });
assert.equal(changed.submit('offline', 1, repaired), 'budget');
assert.deepEqual(changed.state().pins, {});
const live = writer(base);
assert.equal(live.submit('old', 0, ['G']), 'fenced');
assert.equal(live.submit('first', 1, ['L', 'G']), 'committed');
assert.equal(live.submit('first', 1, ['G', 'L']), 'committed');
assert.equal(live.submit('first', 1, ['S']), 'key-reuse');
assert.equal(live.submit('second', 1, ['S']), 'budget');
assert.equal(live.submit('third', 1, ['cheap']), 'committed');
assert.deepEqual(live.state().pins, { grid: 4, labels: 4, shadows: 2 });
assert.deepEqual(base.pins, {});
console.log('PASS: six orders, set semantics, conflicts, stale preview, fencing and retries');
