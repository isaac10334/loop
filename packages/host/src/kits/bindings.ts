/** Data-only provider review. The host must independently verify files,
 * imported interfaces, provenance, grants and the current application plan. */
import type { ResolvedHostPlan, TargetKind, VersionedId } from './contracts.js';

export interface ProviderPin {
  readonly key: string;
  readonly artifact: string;
}
export interface ProviderObservation extends ProviderPin {
  readonly imports: readonly string[];
  readonly exports: readonly string[];
}
export interface ProviderOffer extends ProviderObservation {
  readonly identity: VersionedId;
  readonly kind: 'application' | 'component' | 'trusted-plugin' | 'cargo' | 'npm';
  readonly profile: VersionedId;
  readonly target: TargetKind;
  /** Runtime host key within the selected target. */
  readonly host: string;
  /** True only for independently qualified stateless implementations. */
  readonly stateless?: boolean;
  readonly lockDigest: string;
  readonly origin: string;
  readonly trust: string;
  readonly service?: string | null;
  readonly routes: readonly string[];
  readonly rights: readonly string[];
}
export interface ProviderSlot {
  readonly importer: string;
  readonly key: string;
  readonly contract: string;
  readonly kind: 'single' | 'named' | 'collection' | 'pipeline' | 'routed';
  readonly selector?: string | null;
  /** Ordered for pipelines and collections. Empty means require a unique eligible match. */
  readonly choices: readonly ProviderPin[];
}
export interface BindingLock {
  readonly importer: string;
  readonly slot: string;
  readonly providers: readonly ProviderPin[];
}
export interface BindingGrant {
  /** Exact planId of the recipient target. This record is never a grant handle. */
  readonly recipient: string;
  readonly importer: string;
  readonly artifact: string;
  readonly right: string;
}
export interface BindingState {
  readonly digest: string;
  readonly root: string;
  readonly developmentHost: string;
  readonly targetPlanId: string;
  readonly runtime: VersionedId;
  readonly buildInputs: string;
  readonly providers: readonly ProviderOffer[];
  readonly slots: readonly ProviderSlot[];
  readonly locks: readonly BindingLock[];
  readonly grants: readonly BindingGrant[];
}
export interface BindingRequest {
  readonly schemaVersion: 1;
  readonly developmentHost: string;
  readonly target: ResolvedHostPlan;
  readonly runtime: VersionedId;
  readonly root: string;
  readonly providers: readonly ProviderOffer[];
  readonly observed: readonly ProviderObservation[];
  readonly slots: readonly ProviderSlot[];
  readonly approved: readonly BindingGrant[];
  readonly previous?: BindingState | null;
}
export interface BindingReview {
  readonly schemaVersion: 1;
  readonly planId: string;
  readonly state: BindingState;
  readonly order: readonly string[];
  readonly observed: readonly ProviderObservation[];
  readonly target: {
    readonly id: string;
    readonly kind: TargetKind;
    readonly kit: VersionedId;
    readonly profile: VersionedId;
    readonly configDigest: string;
    readonly source: string;
    readonly toolchain: ResolvedHostPlan['toolchain'];
    readonly locks: ResolvedHostPlan['inputs']['lockDigests'];
  };
  readonly lockDelta: readonly {
    readonly importer: string;
    readonly slot: string;
    readonly before: readonly ProviderPin[];
    readonly after: readonly ProviderPin[];
  }[];
  readonly grantDelta: { readonly added: readonly BindingGrant[]; readonly removed: readonly BindingGrant[] };
  /** Estimated minimum work. Live replacement still needs a qualified host and explicit approval. */
  readonly action: 'unchanged' | 'live' | 'restart' | 'rebuild';
  readonly rollback: string | null;
  readonly activated: false;
}
