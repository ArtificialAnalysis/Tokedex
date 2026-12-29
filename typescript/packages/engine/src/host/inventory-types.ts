import type { FidelityPolicy } from '@tokedex/core/ir';
import type { CompiledBatchCapability } from '../batch/native-batch.js';
import type { StrategyTreeEvaluation, StrategyTreeMember } from '@tokedex/provider-configuration/strategy';
import type { StrategyTreeError } from '@tokedex/provider-configuration';
import type { ModelGroupFailureClass } from '../contracts/failure-classes.js';

/** Conservative client settings from admitted authority, shared by every serving member. */
export interface CompiledClientProfile {
  /** Attachment kinds with at least one serving deployment. Admission still checks each complete request. */
  readonly inputModalities?: readonly ('image' | 'file')[];
  /** Every serving candidate's upstream wire dialect; a singleton identifies one common protocol. */
  readonly providerDialectIds: readonly string[];
  readonly reasoningEfforts: readonly string[];
  /**
   * The efforts every member admits, where that is fewer than
   * `reasoningEfforts`. A setup that sends one of these keeps every member as
   * a failover; one of the others reaches only the members that admit it.
   */
  readonly sharedReasoningEfforts?: readonly string[];
  /**
   * For a coding-agent setup's default only: the efforts the members other
   * than those fixed at `max` share, where members fixed at `max` narrow
   * `sharedReasoningEfforts`. Routing never reads it.
   */
  readonly setupReasoningEfforts?: readonly string[];
  readonly reasoningModes: readonly string[];
  /** Summary values admitted by every serving member, omitted when none are shared. */
  readonly reasoningSummaries?: readonly string[];
  /** Fidelity modes in which this route admits Responses function-tool namespaces. */
  readonly toolNamespaceModes?: readonly FidelityPolicy[];
  /** Every serving member carries a native Chat prompt cache key. */
  readonly supportsScopedChatCaching?: true;
  readonly maxToolDefinitions?: number;
  /** False when the catalogue rules out function tool calls on this route. */
  readonly functionTools?: false;
  /** Every eligible member that serves function calls needs an explicit choice. */
  readonly requiresExplicitToolChoice?: true;
  /** Every serving member runs OpenAI's tool search. */
  readonly toolSearch?: true;
  readonly fidelityModes: readonly ('strict' | 'best_effort')[];
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
}

/** A non-executable, immutable description of an admitted public Group. */
export interface CompiledGroupInventory {
  readonly whenUnavailableGroupId?: string;
  /** Catalogue provider identities for operator provider selection, independent of readiness. */
  readonly providerIds?: readonly string[];
  /** The sealed routing strategy that orders the Group's members, such as `routing.ordered.v1`. */
  readonly routingStrategyId?: string;
  readonly clientProfile?: CompiledClientProfile;
  readonly nativeBatch?: readonly CompiledBatchCapability[];
  readonly providerManagedFallback?: { readonly targetModelIds: readonly string[]; readonly defaultEnabled: boolean };
  readonly configurationRevision: string;
  readonly configurationContentDigest: string;
  readonly tenantId: string;
  readonly groupId: string;
  readonly clientDialectId: string;
  readonly publicModelId: string;
  /** `false` when only fallback rules and ModelGroup candidates reach the Group; `publicModelId` then only names it. */
  readonly addressable: boolean;
  /** Code-visible operation facts, retained for gateway route admission only. */
  readonly semanticOperationId: string;
  /** Absent when the Group's members speak several APIs, so no URL-model route names it. */
  readonly nativeOperationId?: string;
  /** Every slice's continuation domain. */
  readonly continuationDomainId: string;
  readonly continuationPolicyId: string;
  /** Sealed public request grammar selected by the admitted projection. */
  readonly requestContractId: string;
  readonly enabled: boolean;
  readonly listed: boolean;
  /** Exact endpoint configuration and gateway-local credential readiness, never provider entitlement. */
  readonly available: boolean;
  /**
   * The providers this discovery's caller can be routed to now, through the
   * Group and its fallback Groups: the values a request's provider pin can
   * name and be served. Sorted; absent from structural routes.
   */
  readonly readyProviderIds?: readonly string[];
  readonly projectionContractId: string;
  readonly projectionContractVersion: string;
  readonly trustedProjectionImplementationId: string;
  readonly trustedProjectionImplementationVersion: string;
  /** Safe selected deployment identities, used for continuation affinity checks. */
  readonly deploymentIds: readonly string[];
  /**
   * The largest reviewed context window among the members; absent unless every
   * member has one. A request too long for a member runs only on members it
   * fits, where its size can be estimated.
   */
  readonly contextWindowTokens?: number;
}

/** Non-executable inspection of local readiness under authored limits, without a request. */
export interface ModelGroupReadiness {
  readonly candidates: readonly { readonly modelId: string; readonly groupId: string; readonly available: boolean; readonly reason?: string }[];
  /** First ready member in the supplied engine ranking. */
  readonly pick?: string;
}

/** Management-only inspection against the engine's admitted Group bindings. */
export interface ModelGroupReadinessInput {
  readonly members: readonly { readonly modelId: string; readonly groupId: string; readonly providers?: readonly string[] }[];
  readonly rankedModels: readonly string[];
}

/** A non-executable, immutable description of one admitted ModelGroup dialect. */
export interface CompiledModelGroupInventory {
  readonly candidateCoverage?: 'per-dialect';
  readonly clientProfile?: CompiledClientProfile;
  readonly nativeBatch?: readonly CompiledBatchCapability[];
  readonly configurationRevision: string;
  readonly configurationContentDigest: string;
  readonly tenantId: string;
  readonly modelGroupId: string;
  readonly clientDialectId: string;
  readonly publicModelId: string;
  readonly enabled: boolean;
  readonly listed: boolean;
  /** A candidate has a configured endpoint and credential-ready deployment, and ranking has reviewed facts. */
  readonly available: boolean;
  /** The providers this discovery's caller can be routed to now through any candidate, within the router's own provider limits. */
  readonly readyProviderIds?: readonly string[];
  /** Why this ModelGroup cannot serve; absent while it can. */
  readonly unavailableReason?: 'no-ready-candidate' | 'no-qualifying-member';
  readonly strategySource: 'reviewed' | 'operator';
  readonly strategyExplanation?: StrategyTreeEvaluation<StrategyTreeMember>['explanation'];
  readonly strategyExclusions?: StrategyTreeEvaluation<StrategyTreeMember>['excluded'];
  readonly strategyErrors?: readonly StrategyTreeError[];
  readonly modelGroupStrategyId: string;
  readonly modelGroupStrategyVersion: string;
  readonly maxRequestNativeAttempts: number;
  readonly fallbackEligibleFailureClasses: readonly ModelGroupFailureClass[];
  /** Candidate DeploymentGroups in authored member order. */
  readonly candidateGroupIds: readonly string[];
  readonly candidates: readonly { readonly modelId: string; readonly groupId: string }[];
  readonly readiness: ModelGroupReadiness;
  /** The capabilities every candidate shares, for discovery only. */
  readonly capabilities: readonly string[];
  readonly contextWindowTokens?: number;
  /** The members another authority owns that the host offered this dialect, each with why it is left out when it is. */
  readonly foreignMembers?: readonly CompiledForeignMemberStatus[];
  /** The owner's Groups those members serve through, for hosts that bind each candidate. */
  readonly foreignCandidates?: readonly CompiledGroupRoute[];
}

/** The members offered a router dialect this configuration does not serve with them, such as one it does not author. */
export interface CompiledUnplacedForeignMembers {
  readonly modelGroupId: string;
  readonly clientDialectId: string;
  readonly foreignMembers: readonly CompiledForeignMemberStatus[];
}

export interface CompiledForeignMemberStatus {
  readonly publicModelId: string;
  /** The owner's Group, when the member serves. */
  readonly groupId?: string;
  readonly available: boolean;
  readonly reason?: string;
}

/**
 * Members a separately sealed authority owns, offered to this configuration's
 * own authored routers. Each serves under its owner's Group, credentials and
 * endpoint configuration; the router keeps ranking, health, continuation and
 * receipts. A member has no reviewed facts, so a strategy reading one leaves
 * it out.
 */
export interface CompiledForeignMembers {
  /** The engine `createEngine` returned for the owning authority; absent when it could not be built. */
  readonly owner?: object;
  readonly routers: readonly {
    readonly modelGroupId: string;
    readonly clientDialectId: string;
    /** The authored budget, which counts these members; the router's sealed budget counts none. */
    readonly maxRequestNativeAttempts?: number;
    readonly members: readonly {
      /** Zero-based place among the router's members in authored order. */
      readonly position: number;
      /** The member's address on the owner, on this dialect. */
      readonly publicModelId: string;
      /** The host's reason this member must not serve, such as one that has not qualified. */
      readonly unavailableReason?: string;
    }[];
  }[];
}

/** Structural route authority, independent of credentials and endpoint availability. */
export type CompiledGroupRoute = Omit<CompiledGroupInventory, 'available' | 'nativeBatch' | 'readyProviderIds'>;

export type CompiledModelGroupRoute = Omit<CompiledModelGroupInventory, 'available' | 'unavailableReason' | 'nativeBatch' | 'readiness' | 'readyProviderIds'>;

export interface CompiledRoutes {
  readonly groups: readonly CompiledGroupRoute[];
  readonly modelGroups: readonly CompiledModelGroupRoute[];
}

/** One deployment's facts, for listing the providers behind a model. Inspection only. */
export interface CompiledDeploymentProfile {
  readonly deploymentId: string;
  readonly providerId: string;
  readonly providerApiId: string;
  readonly endpointId: string;
  readonly upstreamModelId: string;
  /** Whether a call with the inspection's scope could dispatch to it now. */
  readonly ready: boolean;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
  /** The reasoning efforts its bound operations admit. */
  readonly reasoningEfforts: readonly string[];
  /** Whether a native Batch operation is reviewed as supported on it. */
  readonly nativeBatch: boolean;
  /** The Groups it serves through, with the address and API each has. */
  readonly groups: readonly { readonly groupId: string; readonly publicModelId: string; readonly clientDialectId: string; readonly addressable: boolean }[];
}
