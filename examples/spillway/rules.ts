import { createHash } from 'node:crypto';
import { stepUnder, type State } from './basin.js';

export type Rules = 1 | 2;
export type Flow = { version: 1; type: 'flow'; rules: Rules; component: string; table: number[] };
export type Boundary = {
  world: string;
  generation: number;
  revision: number;
  digest: string;
  from: Rules;
  flow: Flow;
};
export const hash = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
export function reference(rules: Rules): Flow {
  return {
    version: 1,
    type: 'flow',
    rules,
    component: rules === 1 ? 'builtin:v1' : 'candidate:v2',
    table: Array.from({ length: 33 }, (_, gap) => Number(gap >= rules)),
  };
}

// Hosts accept only a fully evaluated finite policy. Neither network callers
// nor a downloaded file can supply executable code to this process. A digest
// is provenance for review, never permission to select a transition.
export function validate(value: unknown): Flow {
  const f = value as Flow;
  if (
    !f ||
    f.version !== 1 ||
    f.type !== 'flow' ||
    (f.rules !== 1 && f.rules !== 2) ||
    Object.keys(f).length !== 5 ||
    !Array.isArray(f.table) ||
    f.table.length !== 33 ||
    typeof f.component !== 'string' ||
    (!(f.rules === 1 && f.component === 'builtin:v1') && !/^[0-9a-f]{64}$/.test(f.component))
  )
    throw Error('E_FLOW');
  const expected = reference(f.rules);
  for (let i = 0; i < 33; i++) if (f.table[i] !== expected.table[i]) throw Error('E_FLOW');
  return { ...expected, component: f.component };
}
export function compare(head: Omit<Boundary, 'flow'>, saved: State, flow: Flow) {
  if (head.from === flow.rules) throw Error('E_UNCHANGED');
  const project = (table: number[]) => {
    let state = saved;
    return Array.from({ length: 8 }, () => {
      state = stepUnder(state, { kind: 'flow' }, table);
      return {
        digest: hash(JSON.stringify(state)),
        crossed: state.water.reduce((n, v, i) => n + (i % 8 > 3 ? v : 0), 0),
      };
    });
  };
  const before = project(reference(head.from).table),
    after = project(flow.table);
  return {
    boundary: { ...head, flow },
    before,
    after,
    firstDifference: after.findIndex((a, i) => a.digest !== before[i]!.digest),
  };
}
