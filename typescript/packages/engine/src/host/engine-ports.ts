import type { CompiledDeploymentGroup, ProjectionContract, CompiledGroupOperation, RoutingStrategy, ModelGroupStrategy } from '@tokedex/provider-configuration';
import type {
  CanonicalResponseRequest,
  FidelityDegradation,
  FidelityDecision,
  ModelStreamEvent,
  ContinuationLeaseStore,
  SensitiveValueResolver,
} from '@tokedex/core/ir';
import type { UpstreamCapabilityAuthority } from '@tokedex/provider-configuration/upstream-capability-authority';
import type { CompiledAuthenticationResolver, CompiledSlotResolver } from '../bindings/compiled-bindings.js';
import type { LifecycleObserver, RouterLifecycleEvent } from '@tokedex/core';
import type { HealthTracker } from '../credentials/health/index.js';
import type { CompiledBatchOptions } from '../batch/native-batch.js';

/**
 * Projection code is composed by a gateway. Compiled catalogue data may select an
 * exact reviewed identity, but it cannot provide a transform or load code.
 */
export interface TrustedProjectionImplementation {
  readonly implementationId: string;
  readonly implementationVersion: string;
  assertProjection(input: {
    readonly tenantId: string;
    readonly group: CompiledDeploymentGroup;
    readonly projection: ProjectionContract;
  }): void;
  /**
   * Code-owned request preparation. It receives the sealed Group contract but
   * never the member list or routing state, so a projection cannot select a
   * deployment or widen the compiled policy.
   */
  prepareCanonicalRequest(input: {
    readonly tenantId: string;
    readonly group: CompiledDeploymentGroup;
    readonly operation: CompiledGroupOperation;
    readonly request: CanonicalResponseRequest;
    /** What the Engine has already declared for this request; a projection may lose only what is here. */
    readonly declaredDegradations: readonly FidelityDegradation[];
  }): CanonicalResponseRequest | TrustedPreparedRequest;
  /** Vetoes a selected canonical fidelity decision before provider dispatch. */
  admitFidelity(input: {
    readonly tenantId: string;
    readonly group: CompiledDeploymentGroup;
    readonly operation: CompiledGroupOperation;
    readonly decision: FidelityDecision;
  }): void | Promise<void>;
  /** Creates an immutable request-scoped projection for the exact admitted stream contract. */
  createStreamProjection(input: {
    /** The dialect of the provider whose attempt this projects; absent when the stream ends before one. */
    readonly providerDialectId?: string;
    readonly tenantId: string;
    readonly group: CompiledDeploymentGroup;
    /** Actual output loss, available to terminal public metadata without delaying ordinary frames. */
    readonly responseProjectionReport?: () => FidelityDecision | undefined;
    /** The request's include named reasoning.encrypted_content. */
    readonly encryptedReasoningRequested?: boolean;
  }): TrustedStreamProjection;
}

/**
 * A projection may drop a client-dialect convention that has no canonical
 * carrier on the selected target. Ordinary degradations still require the
 * Group's provider request admission; separately reviewed projection omissions
 * are retained independently for the serving-facing disclosure.
 */
export interface TrustedPreparedRequest {
  readonly request: CanonicalResponseRequest;
  readonly degradations: readonly FidelityDegradation[];
  /** Sealed projection-owned omissions, separate from provider request admission. */
  readonly projectionOmissions?: readonly FidelityDegradation[];
}

/** Protocol-bound public events. The Engine intentionally does not interpret their shape. */
export interface TrustedStreamProjection {
  project(event: ModelStreamEvent): readonly unknown[];
}

export interface TrustedProjectionRegistry {
  /** Digest of the installed reviewed projection-contract snapshot. */
  readonly projectionRegistryContentDigest: string;
  get(implementationId: string, implementationVersion: string): TrustedProjectionImplementation | undefined;
}

/** Digest-pinned, code-composed routing strategy authority. */
export interface TrustedRoutingStrategyRegistry {
  readonly routingStrategyRegistryContentDigest: string;
  get(routingStrategyId: string, routingStrategyVersion: string): RoutingStrategy | undefined;
}

/** Digest-pinned cross-model selection authority for ModelGroups. */
export interface TrustedModelGroupStrategyRegistry {
  readonly modelGroupStrategyRegistryContentDigest: string;
  readonly strategies: readonly ModelGroupStrategy[];
  get(modelGroupStrategyId: string, modelGroupStrategyVersion: string): (ModelGroupStrategy & { readonly strategyDigest: string }) | undefined;
}

/**
 * Digest-pinned behavior authority.  A compiled document carries the selected
 * definitions for reproducibility, but those bytes are not executable
 * authority until they exactly match this installed registry.
 */
export interface TrustedBehaviorRegistry extends UpstreamCapabilityAuthority {}

/** Trusted gateway-composed ports, fixed for the lifetime of a compiled Engine. */
export interface CompiledEnginePorts {
  /** Operator orders also compile to routing.ordered.v1, so the strategy alone cannot distinguish them. */
  readonly operatorOrderedGroups?: ReadonlySet<string>;
  readonly authentication: CompiledAuthenticationResolver;
  readonly slotResolver?: CompiledSlotResolver;
  readonly continuationStore: ContinuationLeaseStore;
  /** Gateway storage ceiling for catalogue-owned replay retention. */
  readonly continuationStorageTtlMs?: number;
  /** Legacy Core lease override for non-catalogue continuation paths. */
  readonly leaseTtlMs?: number;
  readonly now?: () => number;
  /**
   * Waits out a follow-up turn's wait before it retries a deployment in place.
   * Replaceable so tests need not wait in real time; defaults to a timer that
   * honours the signal.
   */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly randomUuid?: () => string;
  readonly secrets?: SensitiveValueResolver;
  readonly observer?: LifecycleObserver<RouterLifecycleEvent>;
  /** Host-owned provider key cooling and its replication; compiled routing remains sealed. */
  readonly health?: HealthTracker;
  /** Test/composition fetch port used for admitted provider requests. */
  readonly fetchImpl?: typeof fetch;
  readonly nativeBatch?: CompiledBatchOptions;
  readonly keepRaw?: boolean;
  /**
   * Fetches a document URL under the host's own egress policy, for a member
   * whose wire carries documents only inline.
   */
  readonly documentFetch?: typeof fetch;
  /** How many documents, and how many of their bytes, one request may have fetched. */
  readonly documentLimits?: CompiledDocumentLimits;
}

export interface CompiledDocumentLimits {
  readonly maxDocuments?: number;
  readonly maxTotalDocumentBytes?: number;
}
