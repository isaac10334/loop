/** Local capability attenuation, named provider substitution, and draft/promote checkpoints (LK-23).
 *
 * Explicitly distinguishes owned in-memory state rollback from committed external I/O.
 */

export interface AttenuatedGrant {
  readonly scopeId: string;
  readonly rights: ReadonlySet<string>;
  readonly revoked: boolean;
  attenuate(childScopeId: string, requestedRights: readonly string[]): AttenuatedGrant;
  hasRight(right: string): boolean;
  revoke(): void;
}

export function createAttenuatedGrant(scopeId: string, initialRights: readonly string[]): AttenuatedGrant {
  const rights = new Set(initialRights);
  let revoked = false;
  const children: AttenuatedGrant[] = [];
  const grant: AttenuatedGrant = {
    scopeId,
    get rights(): ReadonlySet<string> {
      // ReadonlySet is only a compile-time restriction for JS consumers.
      return new Set(rights);
    },
    get revoked(): boolean {
      return revoked;
    },
    attenuate(childScopeId: string, requestedRights: readonly string[]): AttenuatedGrant {
      if (revoked) throw new Error('E_GRANT_REVOKED: parent grant has been revoked');
      // Read caller-owned data once. A getter may even revoke the parent.
      const requested = [...requestedRights];
      if (revoked) throw new Error('E_GRANT_REVOKED: parent grant has been revoked');
      for (const r of requested) {
        if (!rights.has(r)) {
          throw new Error(`E_GRANT_WIDENING: child scope '${childScopeId}' requested right '${r}' not held by '${scopeId}'`);
        }
      }
      const child = createAttenuatedGrant(childScopeId, requested);
      children.push(child);
      return child;
    },
    hasRight(right: string): boolean {
      return !revoked && rights.has(right);
    },
    revoke(): void {
      revoked = true;
      for (const child of children) child.revoke();
    },
  };
  return grant;
}

export interface DraftCheckpoint<S> {
  readonly baseGeneration: number;
  readonly schemaVersion: number;
  candidateState: S;
  readonly committedExternalIo: string[];
}

export interface CheckpointStore<S> {
  readonly schemaVersion: number;
  readonly generation: number;
  readonly state: S;
  beginDraft(): DraftCheckpoint<S>;
  promote(
    draft: DraftCheckpoint<S>,
    grant: AttenuatedGrant,
    validateCommit?: (candidate: S) => void | Promise<void>,
  ): Promise<number>;
  rollback(): number | undefined;
}

/**
 * Promote a snapshot of the submitted draft. Validation receives a separate copy,
 * not a mutable staging area. A concurrent commit, rollback or revocation invalidates
 * pending validation. Rollback restores owned state only, never external I/O.
 * Use trusted grants and a faithful clone that isolates all mutable data (no shared
 * memory). Treat the live state as read-only; edit a draft instead.
 */
export function createCheckpointStore<S>(
  schemaVersion: number,
  initialState: S,
  clone: (s: S) => S = s => structuredClone(s),
): CheckpointStore<S> {
  let generation = 1;
  // Unlike the public generation, this token never rolls back.
  let revision = Symbol();
  let state = clone(initialState);
  const history: Array<{ generation: number; state: S }> = [];
  return {
    schemaVersion,
    get generation() {
      return generation;
    },
    get state() {
      return state;
    },
    beginDraft(): DraftCheckpoint<S> {
      return {
        baseGeneration: generation,
        schemaVersion,
        candidateState: clone(state),
        committedExternalIo: [],
      };
    },
    async promote(
      draft: DraftCheckpoint<S>,
      grant: AttenuatedGrant,
      validateCommit?: (candidate: S) => void | Promise<void>,
    ): Promise<number> {
      const started = revision;
      const { baseGeneration, schemaVersion: schema } = draft;
      function checkCommit() {
        if (grant.revoked) throw new Error('E_GRANT_REVOKED: grant has been revoked');
        if (!grant.hasRight('promote')) {
          throw new Error('E_UNAUTHORIZED_PROMOTION: grant lacks required promote right');
        }
        if (schema !== schemaVersion) {
          throw new Error(`E_SCHEMA_MISMATCH: draft schema v${schema} != v${schemaVersion}`);
        }
        if (baseGeneration !== generation || started !== revision) {
          throw new Error(`E_STALE_GENERATION: draft base ${baseGeneration} is no longer current`);
        }
      }
      checkCommit();
      const candidate = clone(draft.candidateState);
      if (validateCommit) await validateCommit(clone(candidate));
      const previous = clone(state);
      // No await or caller code between the final check and the owned writes.
      checkCommit();
      history.push({ generation, state: previous });
      state = candidate;
      revision = Symbol();
      generation += 1;
      return generation;
    },
    rollback(): number | undefined {
      const prev = history.pop();
      if (!prev) return undefined;
      state = prev.state;
      generation = prev.generation;
      revision = Symbol();
      return generation;
    },
  };
}

/** Named provider substitution table keeping draft preview bindings isolated from live bindings. */
export interface ProviderSubstitutionMap {
  registerLive(capabilityId: string, providerId: string): void;
  substituteForDraft(capabilityId: string, substituteProviderId: string): void;
  resolveLive(capabilityId: string): string | undefined;
  resolveDraft(capabilityId: string): string | undefined;
  clearDraft(): void;
}

export function createProviderSubstitutionMap(): ProviderSubstitutionMap {
  const live = new Map<string, string>();
  const draft = new Map<string, string>();
  return {
    registerLive(capabilityId, providerId) {
      live.set(capabilityId, providerId);
    },
    substituteForDraft(capabilityId, substituteProviderId) {
      draft.set(capabilityId, substituteProviderId);
    },
    resolveLive(capabilityId) {
      return live.get(capabilityId);
    },
    resolveDraft(capabilityId) {
      return draft.get(capabilityId) ?? live.get(capabilityId);
    },
    clearDraft() {
      draft.clear();
    },
  };
}

/** Revoke a grant and await all tracked in-flight operations to settle before returning. */
export async function revokeAndJoin(
  grant: AttenuatedGrant,
  pendingOperations: readonly Promise<unknown>[],
): Promise<PromiseSettledResult<unknown>[]> {
  grant.revoke();
  return Promise.allSettled(pendingOperations);
}
