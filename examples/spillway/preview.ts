import { stepUnder, type State, type Action } from './basin.js';

export type Base = { generation: number; revision: number; rules: 1 | 2; state: State };
export type Proposal = { base: Base; action: Action; after: State };

// Only data is staged. There is no path here to a seat, a session or a write.
export function preview(view: Base, action: Action): Proposal {
  const { generation, revision, rules, state } = view;
  const base = structuredClone({ generation, revision, rules, state });
  const table = Array.from({ length: 33 }, (_, gap) => Number(gap >= rules));
  return { base, action: structuredClone(action), after: stepUnder(base.state, action, table) };
}
export function current(view: Base, p: Proposal) {
  return (
    view.generation === p.base.generation && view.revision === p.base.revision && view.rules === p.base.rules
  );
}
export function rebase(view: Base, p: Proposal) {
  if (view.generation !== p.base.generation || view.rules !== p.base.rules || view.revision < p.base.revision)
    throw Error('Cannot rebase across owners or flow versions.');
  return preview(view, p.action);
}
