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
      return rights;
    },
    get revoked(): boolean {
      return revoked;
    },
    attenuate(childScopeId: string, requestedRights: readonly string[]): AttenuatedGrant {
      if (revoked) throw new Error('E_GRANT_REVOKED: parent grant has been revoked');
      for (const r of requestedRights) {
        if (!rights.has(r)) {
          throw new Error(`E_GRANT_WIDENING: child scope '${childScopeId}' requested right '${r}' not held by '${scopeId}'`);
        }
      }
      const child = createAttenuatedGrant(childScopeId, requestedRights);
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

export function createCheckpointStore<S>(
  schemaVersion: number,
  initialState: S,
  clone: (s: S) => S = s => structuredClone(s),
): CheckpointStore<S> {
  let generation = 1;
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
      if (grant.revoked) throw new Error('E_GRANT_REVOKED: grant has been revoked');
      if (!grant.hasRight('promote')) {
        throw new Error('E_UNAUTHORIZED_PROMOTION: grant lacks required promote right');
      }
      if (draft.schemaVersion !== schemaVersion) {
        throw new Error(`E_SCHEMA_MISMATCH: draft schema v${draft.schemaVersion} != v${schemaVersion}`);
      }
      if (draft.baseGeneration !== generation) {
        throw new Error(`E_STALE_GENERATION: draft base ${draft.baseGeneration} != current ${generation}`);
      }
      if (validateCommit) {
        await validateCommit(draft.candidateState);
      }
      history.push({ generation, state: clone(state) });
      state = clone(draft.candidateState);
      generation += 1;
      return generation;
    },
    rollback(): number | undefined {
      const prev = history.pop();
      if (!prev) return undefined;
      state = prev.state;
      generation = prev.generation;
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
