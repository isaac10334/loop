/** Application-owned commands. Reducers are pure and must check inverse preconditions. */
export type Fact<C> = Readonly<{ head: number; actor: string; command: C; undoOf?: number }>;
export type Apply<S, C> = (state: S, command: C) => { state: S; inverse: C };
export interface LocalDocument<S, C> {
  readonly head: number;
  readonly state: S;
  subscribe(listener: (fact: Fact<C>) => void): () => void;
  submit(actor: string, command: C, expectedHead: number): Promise<Fact<C>>;
  undo(actor: string, expectedHead: number): Promise<Fact<C>>;
  dispose(): void;
}

export interface Change<C> { fact: Fact<C>; inverse: C }
export interface Journal<S, C> {
  /** Atomically check the previous head, guard, append the event and enqueue its outbox record. */
  append(state: S, change: Change<C>, guard: () => void): Promise<void>;
  close(): void;
}

/** A single writer per open session. Competing writers are fenced by the journal. */
export function createDocument<S, C>(initial: S, apply: Apply<S, C>, options: {
  authorize?: (actor: string, command: C) => boolean;
  journal?: Journal<S, C>;
  history?: readonly Change<C>[];
  report?: (error: unknown) => void;
} = {}): LocalDocument<S, C> {
  const listeners = new Set<(fact: Fact<C>) => void>();
  const undo = new Map<string, Change<C>[]>();
  let state = initial, head = 0, closed = false;
  let tail = Promise.resolve();

  function accepted(change: Change<C>) {
    const { actor, undoOf } = change.fact;
    const stack = undo.get(actor) ?? [];
    if (undoOf === undefined) stack.push(change);
    else if (stack.pop()?.fact.head !== undoOf) throw Error('E_HISTORY');
    undo.set(actor, stack);
    head = change.fact.head;
  }
  for (const change of options.history ?? []) {
    if (change.fact.head !== head + 1) throw Error('E_HISTORY');
    accepted(change);
  }
  function check() { if (closed) throw Error('E_DISPOSED'); }
  function enqueue(actor: string, expected: number, request: {command: C} | 'undo') {
    const next = tail.then(async () => {
      check();
      if (!actor.trim()) throw Error('E_ACTOR');
      if (head !== expected) throw Error('E_STALE_HEAD');
      const prior = undo.get(actor)?.at(-1);
      if (request === 'undo' && !prior) throw Error('E_NOTHING_TO_UNDO');
      const command = request === 'undo' ? structuredClone(prior!.inverse) : request.command;
      function guard() {
        check();
        if (options.authorize && !options.authorize(actor, command)) throw Error('E_DENIED');
      }
      guard();
      const result = apply(state, command);
      const fact = { actor, command, head: head + 1, ...(request === 'undo' ? { undoOf: prior!.fact.head } : {}) };
      const change = structuredClone({fact, inverse: result.inverse});
      if (options.journal) await options.journal.append(result.state, change, guard);
      else guard();
      state = result.state;
      accepted(change);
      for (const listener of [...listeners]) {
        if (!listeners.has(listener)) continue;
        try { listener(structuredClone(fact)); } catch (error) { (options.report ?? console.error)(error); }
      }
      return structuredClone(fact);
    });
    tail = next.then(() => {}, () => {});
    return next;
  }
  return {
    get head() { return head; }, get state() { return state; },
    subscribe(listener) { check(); listeners.add(listener); return () => listeners.delete(listener); },
    submit(actor, command, expected) { return enqueue(actor, expected, {command: structuredClone(command)}); },
    undo(actor, expected) { return enqueue(actor, expected, 'undo'); },
    dispose() { closed = true; listeners.clear(); options.journal?.close(); },
  };
}
