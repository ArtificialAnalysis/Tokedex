import { carrySearches, hasRawSignedSearch, restoreSearch, signedSearch, type SearchReplay } from '../continuation/search-replay.js';
import { addressedGroupRoutes } from '@tokedex/provider-configuration/address-routes';
import { upstreamCapabilityFailure } from '@tokedex/provider-configuration/upstream-capability-errors';
import { mixesContinuationDomains } from '@tokedex/provider-configuration/vertex-hosts';
import { memberSlice, singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { providerAllowed, snapshotProviderConfinement, type ProviderConfinementLayer } from '../provider-confinement.js';
import { PROVIDER_ORDER_HEADER, PROVIDER_PIN_HEADER, REQUEST_PROVIDER_SOURCE, orderByProviders, providerOrder, refuseUnknownProviders, requestProviderPin, withoutRequestProviderLayer } from '../provider-pin.js';
import { followUpRetryDecision, followUpRetryFailure, isFollowUpTurn, MAX_NATIVE_CALLS_PER_REQUEST } from './follow-up-retry.js';
import { carriesFileReference, providerFileUrlOwner, requestedDocumentType, requestedFileReferences, requestsFileInput, requestsImageInput, requestsMediaInput, type RequestedFileReference } from '@tokedex/codecs/internal/input-modalities';
import { prepareDocumentParts, prepareImageUrlParts, requestAuthorization } from '@tokedex/core/provider-utils';
import { documentUrlsFetchedFor, INLINE_IMAGE_ONLY_CAPABILITY } from './document-input.js';
import { isImmutableUpstreamCapabilityAuthority, type UpstreamCapabilityAuthority } from '@tokedex/provider-configuration/upstream-capability-authority';
import { CHAT_REASONING_OUTPUT, CHAT_REASONING_OUTPUT_STATES, ReasoningEffortSchema } from '@tokedex/provider-configuration/schemas';
import { assertCanonicalInput, canonicalStringify, continuableTerminalResponse, streamFidelityReport, type JsonObject } from '@tokedex/core/ir';
import type {
  CompiledProviderConfiguration,
  CompiledDeployment,
  CompiledOperationContract,
  CompiledDeploymentGroup,
  CompiledGroupOperation,
  CompiledModelGroup,
  CompiledModelGroupStrategy,
  BehaviorContractBinding,
  BehaviorContractDefinition,
  ParameterDomainDefinition,
  ModelGroupStrategy,
  ProjectionContract,
  RoutingStrategy,
  StrategyTree,
  StrategyTreeError,
  TrustedModelMetadata,
} from '@tokedex/provider-configuration';
import { canonicalJson, type JsonValue, operatorStrategyIdentity, reviewedModelGroupStrategyIdentity, compiledStrategyTree, strategyTreeProviderSelections, parseStrategyTreeValue, strategyTreeFactSources, evaluateEffortRankings, offeredRankingEfforts, rankingsFromTable, rankEffortTable, type EffortBasis, type EffortRanking, type EffortRankings, type StrategyTreeEvaluation, type StrategyTreeMember, type StrategyTreeSelectionKeys } from '@tokedex/provider-configuration/strategy';
import { parseServingSelection, type CompiledServingSelection } from './serving-selection.js';
import { evaluateModelGroupSelection } from './strategy-tree.js';
import { resolveShadowRouterPool, type RouterSelectionFacts, type ShadowRouterAmbiguity, type ShadowRouterDefinition, type ShadowRouterUnavailable } from './shadow-router.js';
import { modelGroupAttemptBudgetMaximum, projectionContractJson, projectModelGroupDialects } from '@tokedex/provider-configuration/model-group-projection';
import { admitsDefaultReasoningSummary, assertClassifiedChatControlBindings, inParameterDomain, isParameterDomainSubset, isParameterDomainCovered } from '@tokedex/provider-configuration/behavior-coverage';
import { CHAT_CONTROL_REQUIREMENTS, evaluateMemberBehavior, pairedBehaviorBindings } from './request-behavior.js';
import { emulatesStopSequences, stopEmulatingProvider, stopSequences, type StopEmulationOperation } from './stop-emulation.js';
import {
  ConfigurationError,
  countInputTokens,
  createRouter,
  extractRouterErrorData,
  FidelityAdmissionVeto,
  isCredentialFault,
  ProviderError,
  respond,
  responseContinuationTarget,
  RouterError,
  streamResponse,
  type LifecycleObserver,
  type ProviderClient,
  type ProviderErrorData,
  type ReasoningEffort,
  type RouterErrorData,
  type RouterLifecycleEvent,
} from '@tokedex/core';
import { WireParseError } from '@tokedex/codecs';
import { isPublicSearchUrl } from '@tokedex/codecs/internal/public-wire';
import { builtInToolOfPart, geminiBuiltInTools, isGeminiServerToolItem, type GeminiBuiltInTool } from '@tokedex/codecs/google';
import { assertCompiledOpenAiResponsesNamespacedCustomTools, xaiReasoningOrigin } from '@tokedex/codecs/responses';
import { TOOL_FAMILIES, admitsToolControl, assertToolFamilyReplay, chosenToolFamily, declaredToolFamily, inputToolFamily, nativeInputTypes, nestedLookupSearch, requestedRegistryCapability, toolDeclarations, unnestableTool, type ToolDeclaration } from './tool-families.js';
import { analyzeAnthropicRequest, anthropicStreamFailure, validAnthropicSearchOptions, ANTHROPIC_MESSAGES_PROFILE, compiledAnthropicFallbackIntent, compiledNativeDefaultReasoningEffort, withCompiledAnthropicDefaultEffort, analyzeCompiledAnthropicFallbackRequest, assertCompiledAnthropicCountControls, hasCompiledAnthropicMessageEffort, omitCompiledAnthropicReasoning, hasNativeRequestEnvelope, compiledAnthropicOpenAiReasoning, resolveAnthropicMaxOutputTokens, withCompiledAnthropicReasoning, type CompiledAnthropicFallbackTarget } from '@tokedex/codecs/anthropic';
import { NamedFallbackObservationSession, type NamedFallbackTerminalObservation, type NativeFallbackMemberPlan } from './named-fallback-observation.js';
import { NativeFallbackWitness, nativeWitnessTarget } from './native-fallback-witness.js';
export { NativeFallbackCustodyCeilingError, NativeWitnessCapacityError } from './native-fallback-witness.js';
import { GatewayError, isProviderAccountRefusal, SIGNED_SEARCH_RECOVERY } from '../errors.js';
import { reasoningSettings, reportReasoningChanges } from './reasoning-report.js';
import { fidelityReportHeader } from '../dialects/fidelity.js';
import { CHAT_REASONING_DETAILS_KEY, CHAT_REASONING_ECHO_EXTENSION, chatReasoningReplay, encryptedReasoningRequested, reasoningOrigin, sameReasoningOrigin, withReasoningOrigin, withoutReasoningOrigin, type ReasoningOrigin } from '@tokedex/codecs/openai-chat';
import type { HealthSnapshot, HealthTracker, KeyAttempt } from '../router/index.js';
import { CoolingRefusals, isKeyCoolingRefusal, keyCoolingRefusal } from '../router/key-cooling-refusal.js';
import { MAX_BUFFERED_STREAM_BYTES, type ResponseContinuationWriteReservation, type StoredResponseContinuation } from '../continuation/response-store.js';
import { projectPublicToolResult, projectPublicToolStream } from '../continuation/public-tool-stream.js';
import { projectStoredCanonicalStream, withoutOpaqueContentReplayStateEvent } from '../continuation/stored-response-stream.js';
import { beginCompiledToolCustody, compiledToolCustodyLossPoint, compiledToolCustodyRestored, requiresCompiledToolCustody, supportsCompiledToolCustody, type CompiledToolCustodyTransaction } from './compiled-tool-custody.js';
import { unleasedToolResultsAdmissible } from '../continuation/unleased-tool-results.js';
import { hasPublicToolReplayHandles, publicToolReplayRecordAuthority, type PublicToolReplayStore } from '../continuation/public-tool-replay.js';
import { PublicToolTurnTooLargeError, ResponseContinuationInputTooLargeError, ResponseContinuationKeyError } from '../continuation/response-store.js';
import {
  continuationKeyId,
  continuationLookup,
  continuationLookupReferences,
  assertNativeRequestPreservation,
  nativeRequestPreservation,
  nativeRequestPreservationCapability,
  assertCanonicalResponseRequest,
  assertCanonicalRequestBounds,
  FidelityError,
  markCandidateLocalRefusal,
  isCandidateLocalRefusal,
} from '@tokedex/core/ir';
import {
  issueNativeRequestPreservationPermit,
  revokeNativeRequestPreservationPermit,
} from '@tokedex/core/internal/native-request-preservation';
import type {
  CanonicalResponseRequest,
  ContinuationLeaseStore,
  ContinuationLookupReference,
  FidelityDecision,
  FidelityDegradation,
  FidelityIssue,
  FidelityPolicy,
  ModelInvocationResult,
  ModelStreamEvent,
  InputItem,
  ProviderContinuationLease,
  ToolDefinition,
  SensitiveValueResolver,
  CanonicalResponse,
  Usage,
} from '@tokedex/core/ir';
import {
  compileValidatedCatalogueAdapterBindings,
  precomputedBinding,
  restoreBuildValidatedBinding,
  type PrecomputedBinding,
  approvedCompiledRequestGuard,
  approvedCompiledCapabilityIds,
  approvedCompiledChatControls,
  approvedHasOutputTokenDefault,
  approvedProviderHosted,
  approvedCompiledCustomToolLowering,
  approvedCompiledCustomGrammarRefused,
  createCompiledRoute,
  type CompiledAdapterBinding,
  type CompiledAuthenticationResolver,
  type CompiledBindingIdentity,
  type CompiledCredentialCandidate,
  type CompiledCredentialCandidates,
  type CompiledServingKey,
  type CompiledSlotResolver,
  resolveCompiledEndpoint,
  type CompiledConfigurationValidator,
  type TrustedAdapterImplementation,
  type TrustedAdapterRegistry,
} from './compiled-bindings.js';
import { memberProviderManagedFallback, PROVIDER_MANAGED_NAMED_FALLBACK, PROVIDER_MANAGED_DEFAULT_FALLBACK, SHARED_FALLBACK_TARGET_PARAMETERS } from '@tokedex/provider-configuration/provider-managed-fallback';
import { providerFileIdentity, providerFileSender, requireProviderFileAccount, type CompiledProviderFileAccount } from '../files/provider-file-account.js';
import { requestedProviderFileUris, type ProviderFileUri } from '../files/provider-file-uris.js';

/** The provider wire whose own Files API keeps a file, and reads one back by its URI as `fileData`. */
const GEMINI_FILE_STORE_DIALECT = 'google.generate-content';
import { admitProviderManagedFallback } from './provider-managed-fallback-authority.js';
import { deploymentMessagesWire } from './messages-wire.js';
import { contextFitMembers } from './context-fit.js';
import { mergeResponseProjectionReport, projectResponseEvent, projectResponseOutput, responseProjectionPolicy, type ResponseCarrier } from './response-projection.js';
import {
  nativeBatchBinding, nativeBatchCapability, nativeBatchConnection, nativeBatchDriver, nativeBatchOrigin, requestsBatchSearch, snapshotBatchItems,
  type CompiledBatchCapability, type CompiledBatchJob, type CompiledBatchLocator, type CompiledBatchOptions, type CompiledBatchSubmission,
} from '../serving/native-batch.js';
import type { NativeBatchLifecycle, NativeBatchOperation } from '../serving/native-batch-wire.js';
import { operatorRoute } from './operator-route.js';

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

export interface CompiledProjectedStreamEvent {
  readonly event: ModelStreamEvent;
  readonly publicEvents: readonly unknown[];
  /** Engine-derived: public frames or a continuation lease actually persisted. */
  readonly committed: boolean;
  /** Engine already committed the canonical-history record for this packet's turn. */
  readonly canonicalHistoryPersisted?: true;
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

export type { TrustedModelMetadata } from '@tokedex/provider-configuration';

/**
 * Digest-pinned behavior authority.  A compiled document carries the selected
 * definitions for reproducibility, but those bytes are not executable
 * authority until they exactly match this installed registry.
 */
export interface TrustedBehaviorRegistry extends UpstreamCapabilityAuthority {}

export interface CompiledPublicAddress {
  readonly tenantId: string;
  readonly clientDialectId: string;
  readonly publicModelId: string;
}

export type CompiledFailureClass = 'provider-unavailable' | 'rate-limited' | 'timeout' | 'transport-error';

/** Cross-model failure classes; only a ModelGroup moves on an upstream context-length refusal. */
export type ModelGroupFailureClass = CompiledFailureClass | 'context-length-exceeded';

/** Trusted gateway-composed ports, fixed for the lifetime of a compiled Engine. */
export interface CompiledEnginePorts {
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

/** Request-derived values only; they cannot replace Engine execution authority. */
export interface CompiledProjectedResponse {
  readonly nativeResult: ModelInvocationResult;
  readonly publicResult: ModelInvocationResult;
  /** Request-scoped checked native encoding; commits owned state before returning JSON. */
  readonly finalizeNativeResponse?: (finalView: ModelInvocationResult) => Promise<string>;
  /** The same checked finalization, retaining structured data for in-process clients. */
  readonly finalizeNativeResponseObject?: (finalView: ModelInvocationResult) => Promise<JsonObject>;
}

/** Portable authenticated-scope refusal; gateways own status and error framing. */
export class CompiledTargetPermissionError extends FidelityError {
  constructor(path: string) {
    super([{ code: 'router.target.permission_denied', path, feature: 'native fallback target permission', fidelity: 'unsupported' }], 'request');
    this.name = 'CompiledTargetPermissionError';
  }
}

/**
 * Portable caller-authority refusal: every member that could serve the request
 * is on a provider this call excludes. Gateways own status and error framing.
 */
export class CompiledProviderExcludedError extends FidelityError {
  /** Whether what was excluded is a router member another authority owns, which the caller may not reach, rather than a provider it turned off. */
  readonly foreignMember: boolean;
  constructor(options: { readonly foreignMember?: boolean } = {}) {
    super([{ code: 'router.provider.excluded', path: '$.model', feature: 'provider excluded by caller authority', fidelity: 'unsupported' }], 'request');
    this.name = 'CompiledProviderExcludedError';
    this.foreignMember = options.foreignMember === true;
  }
}

export type CompiledExposureScope = { readonly kind: 'unrestricted' } | { readonly kind: 'models'; readonly publicModelIds: readonly string[] };

export interface CompiledExecutionContext {
  /** A fresh search-id encoder for each attempt, bound to the original public tools. */
  readonly searchReplay?: (deployment: string) => SearchReplay;
  /** Trusted authority layers; every layer must permit the dispatch provider. */
  readonly providerConfinement?: readonly ProviderConfinementLayer[];
  /**
   * The caller's provider order (`x-tokedex-provider-order`), most preferred
   * first. Within each DeploymentGroup the call reaches, the named providers'
   * members are tried first in this order and the rest follow in the Group's
   * own order. It is a preference: a named provider that cannot serve is
   * passed over, and router candidates and fallback Groups keep their order.
   * An id that is no provider here is refused as malformed.
   */
  readonly providerOrder?: readonly string[];
  /**
   * Milliseconds left before this call's deadline, when it has one. A
   * follow-up turn whose wait before an in-place retry is longer moves on
   * instead of waiting.
   */
  readonly remainingMs?: () => number;
  /** Authenticated gateway authority; absence never grants provider-managed targets. */
  readonly exposureScope?: CompiledExposureScope;
  /**
   * Upstream providers (`CompiledDeployment.providerId`) this call's authority
   * may not reach. For this call only, every DeploymentGroup member, fallback
   * Group, ModelGroup candidate, native-fallback target and Batch deployment on
   * one is treated as not ready: routing moves on to another provider, this
   * call never probes the excluded provider's credentials, and a continuation
   * pinned to one is refused. Inventory reads, such as a host's route
   * resolution, still probe every deployment. An empty list excludes nothing.
   */
  readonly excludedProviders?: readonly string[];
  /**
   * Deployments this call may not reach, by id, treated as an excluded
   * provider's are: a host leaves out the members another engine serves
   * (a router's custom members) without naming their providers, which
   * reviewed members may share. An empty list excludes nothing.
   */
  readonly excludedDeployments?: readonly string[];
  /**
   * Whose provider keys this call may use, such as a workspace. The engine
   * passes it unread to `authentication.candidates`; a host without that
   * method ignores it.
   */
  readonly credentialScope?: string;
  /** Host authorization for file references, including those replayed from stored history. */
  readonly authorizeProviderFiles?: (uris: readonly ProviderFileUri[]) => Promise<string | undefined>;
  readonly ownerKey: string;
  readonly lookupReferences?: readonly ContinuationLookupReference[];
  readonly signal?: AbortSignal;
  readonly requestIdOverride?: string;
  /** A stored Engine-issued receipt may pin native continuation replay. */
  readonly requiredServingReceipt?: CompiledServingReceipt;
  /** Gateway observation only; emitted after Core commits the selected route. */
  readonly onServingReceipt?: (receipt: CompiledServingReceipt) => void;
  /** A candidate attempt reached signing, even if signing fails before an identity is available. */
  readonly onProviderKeyAttempt?: () => void;
  /** Nonsecret identity after successful signing; observation never changes execution. */
  readonly onProviderKeySigned?: (key: CompiledServingKey) => void;
  /** Credential provenance after successful direct signing, when the resolver can attest to it. */
  readonly onCredentialSigned?: Parameters<CompiledAuthenticationResolver['resolve']>[2];
  /** A failed inner key attempt, before its replacement begins; Core observes the outer invocation only. */
  readonly onProviderKeyRetry?: (error: RouterErrorData) => void;
  /**
   * The caller's own admission of the complete decision a candidate would be
   * dispatched under, once the Group and its projection have admitted it.
   * Nothing is dispatched while it is pending. Returning nothing, or the same
   * decision, accepts it; returning it with policy `strict` holds the
   * candidate to no loss. Any other decision is refused, so a caller can
   * neither widen what the Group admits nor hide a loss. A throw or rejection
   * vetoes the call: no other member, fallback Group or ModelGroup candidate
   * is tried, and the call rejects with the caller's own error.
   */
  readonly admitFidelity?: (decision: FidelityDecision) => FidelityDecision | void | Promise<FidelityDecision | void>;
  /** Gateway observation only; the accepted decision, before provider dispatch. */
  readonly onFidelityDecision?: (decision: FidelityDecision) => void;
  /** Approved output loss combined with the served attempt's request decision, before projecting the affected public packet. */
  readonly onResponseProjectionReport?: (decision: FidelityDecision) => void;
  /** Gateway metadata only, after actual unpinned tool execution completes successfully. */
  readonly onUnleasedToolCallsServed?: () => void;
  /** Request-scoped, gateway-owned observation after public admission. */
  readonly observer?: LifecycleObserver<RouterLifecycleEvent>;
  /**
   * The served attempt's native payload, for a gateway audit: the buffered body,
   * or each native stream event in order. Honoured only when the Engine's
   * ports set `keepRaw`.
   */
  readonly captureRaw?: (raw: unknown) => void;
  readonly captureRawEvent?: (raw: unknown) => void;
  /** Each attempt's usage as its provider reports it mid-stream, for the spend meter; kept whatever `keepRaw` says. */
  readonly observeUsage?: (usage: Usage) => void;
  /** Gateway observation veto after checked native projection, before owned-state persistence. */
  readonly beforeNativeContinuationCommit?: (response: CanonicalResponse, receipt: CompiledServingReceipt) => void | Promise<void>;
  /** Called once if the served attempt's native events outgrow the buffered stream bound. */
  readonly onRawEventsTruncated?: () => void;
  /** Trusted host reservation for a stored canonical Responses stream. */
  readonly canonicalHistoryStorage?: {
    readonly ownerKey: string;
    readonly reservation: ResponseContinuationWriteReservation;
    readonly now: () => number;
    readonly ttlMs: number;
    readonly reservationExpiresAt: number;
  };
  /**
   * Trusted gateway hint: the caller asked to store this turn, it continues no
   * native handle, and its input alone outgrows the canonical-history record.
   * Only a target that keeps provider-native state can serve it, so a
   * canonical-history Group, or ModelGroup candidate, is refused before dispatch.
   */
  readonly storedTurnExceedsCanonicalHistory?: boolean;
  /**
   * Gateway observation only: every ModelGroup candidate's admission outcome, in
   * ranked order, reported once before dispatch.
   */
  readonly onModelGroupAdmission?: (outcomes: readonly CompiledModelGroupAdmission[]) => void;
  /** Trusted authenticated-principal custody, composed by the public gateway. */
  readonly publicToolReplayStorage?: {
    readonly ownerKey: string;
    readonly store: PublicToolReplayStore;
    readonly now: () => number;
    readonly ttlMs: number;
  };
  /**
   * This call's own sensitive values, answered in place of the `secrets` port,
   * so a reference resolves only through the call that issued it.
   */
  readonly secrets?: SensitiveValueResolver;
  /**
   * An in-process host that is its own client projection, as the SDK is. Its
   * sessions see each native event, its output is what a packet carries, and
   * that output, not the binding's wire frames, commits an attempt. Each
   * provider attempt starts a fresh session until one commits.
   */
  readonly hostStreamProjection?: () => TrustedStreamProjection;
}

export interface CompiledBatchDispatch {
  readonly publicModelId: string;
  readonly deploymentId: string;
  readonly providerId: string;
  readonly operation: NativeBatchOperation;
}

/** Submission honours `excludedProviders`; reopening an existing job ignores it. */
export type CompiledBatchContext = Pick<CompiledExecutionContext, 'exposureScope' | 'excludedProviders' | 'providerConfinement' | 'providerOrder' | 'credentialScope' | 'signal'> & {
  /** The account that owns the files named in this submission, when present. */
  readonly providerFileAccount?: string;
  /** Trusted metadata only, after admission and before provider dispatch. */
  readonly onBatchDispatch?: (identity: CompiledBatchDispatch) => void;
};

/** The authenticated call authority that public discovery uses to check credential readiness. */
export type CompiledDiscoveryContext = Pick<CompiledExecutionContext, 'excludedProviders' | 'providerConfinement' | 'credentialScope'>;

function observeBatchDispatch(context: CompiledBatchContext | undefined, identity: CompiledBatchDispatch): void {
  try { context?.onBatchDispatch?.(Object.freeze(identity)); } catch { /* observation never changes execution */ }
}

/** The providers and deployments a call excludes, as read once at its start. */
type ProviderExclusion = { readonly excludedProviders?: readonly string[] | undefined; readonly excludedDeployments?: readonly string[] | undefined };

/** A member a request's provider pin can name, with the Group and provider context its walk reaches it through. */
type PinMember = {
  readonly tenantId: string;
  readonly group: CompiledPublicGroup;
  readonly deployment: CompiledDeployment;
  readonly context: CredentialContext;
  /** Reached as a router candidate, under the candidate's own fidelity policy. */
  readonly candidate: boolean;
  /** In the Group the walk starts from, not one of its same-model fallbacks. */
  readonly root: boolean;
};

/** The request a Group would admit, prepared, or the refusal it answers instead. */
type PinGroupRequest = { readonly prepared?: CanonicalResponseRequest; readonly refusal?: unknown };

/**
 * A frozen copy of a caller's provider exclusion. A malformed value fails
 * closed rather than reaching a provider the caller meant to exclude; an empty
 * list excludes nothing.
 */
function snapshotExcludedProviders(value: unknown, field = 'excludedProviders', ids = 'provider ids'): readonly string[] | undefined {
  if (value === undefined) return undefined;
  // Copy before validating, so a hole or a getter cannot change what was checked.
  const copy: unknown[] | undefined = Array.isArray(value) ? Array.from(value as unknown[]) : undefined;
  if (copy === undefined || !copy.every((id) => typeof id === 'string' && id.length > 0)) {
    throw new TypeError(`${field} must be a list of ${ids}`);
  }
  return copy.length === 0 ? undefined : Object.freeze([...new Set(copy as string[])]);
}

function excludesProvider(context: ProviderExclusion | undefined, deployment: CompiledDeployment): boolean {
  return context?.excludedProviders?.includes(deployment.providerId) === true || context?.excludedDeployments?.includes(deployment.deploymentId) === true;
}

const snapshotExcludedDeployments = (value: unknown) => snapshotExcludedProviders(value, 'excludedDeployments', 'deployment ids');

/** The call's context without the request's own provider pin: the authority a pin narrows. */
function withoutRequestPin<Context extends CredentialContext>(context: Context): Context {
  const layers = withoutRequestProviderLayer(context.providerConfinement);
  const { providerConfinement: _pinned, ...rest } = context;
  return (layers === undefined ? rest : { ...rest, providerConfinement: layers }) as Context;
}

/**
 * What a pin refusal may recommend in place of the pin: the deployments this
 * caller could dispatch to without it, and, when none qualifies, the refusal
 * of the pinned providers that are ready, which names what to change.
 */
type PinAlternatives = {
  readonly servable: (deployment: CompiledDeployment) => boolean;
  readonly refusal?: () => unknown;
};

function assertProviderConfinement(context: CredentialContext | undefined, deployments: readonly CompiledDeployment[], request?: CanonicalResponseRequest, alternatives?: PinAlternatives): void {
  const layers = context?.providerConfinement;
  if (layers === undefined || deployments.length === 0) return;
  let remaining = deployments;
  // The authority whose limit first left out each provider.
  const limitedBy = new Map<string, string>();
  for (const layer of layers) {
    const allowed = remaining.filter((deployment) => providerAllowed([layer], deployment.providerId));
    if (allowed.length === 0) {
      if (layer.source === REQUEST_PROVIDER_SOURCE) {
        // A pinned provider an authority's limit left out is that authority's refusal, as without the pin.
        const blocker = layer.providers.flatMap((provider) => limitedBy.get(provider) ?? [])[0];
        if (blocker !== undefined) throw new CompiledProviderConfinementError(blocker);
        // The request's own pin emptied what every authority allowed: name what
        // it left out that this caller could dispatch to instead. When nothing
        // qualifies, the pinned providers' own refusal names what to change,
        // so the caller is never sent to a provider that cannot serve.
        const servable = alternatives === undefined ? remaining : remaining.filter(alternatives.servable);
        if (servable.length === 0) {
          const own = alternatives?.refusal?.();
          if (own !== undefined) throw own;
        }
        const refusal = new CompiledProviderNotServedError(layer.providers, servable.map((deployment) => deployment.providerId), 'unservable');
        // Keep the pin error and its alternatives. Other controls may also limit the request.
        if (request?.reasoning?.effort === 'none') refusal.message += ' This request requires reasoning to stay off ($.reasoning.effort = "none").';
        throw refusal;
      }
      throw new CompiledProviderConfinementError(layer.source);
    }
    for (const deployment of remaining) if (!allowed.includes(deployment) && !limitedBy.has(deployment.providerId)) limitedBy.set(deployment.providerId, layer.source);
    remaining = allowed;
  }
}

type EnabledCredentialCandidate = Extract<CompiledCredentialCandidate, { readonly enabled: true }>;

const KEY_STRATEGIES: readonly unknown[] = ['fill-first', 'rotate'] satisfies readonly CompiledCredentialCandidates['strategy'][];
const CANDIDATE_ORIGINS: readonly unknown[] = ['workspace', 'global', 'environment'] satisfies readonly CompiledCredentialCandidate['origin'][];

/**
 * A frozen copy of the keys a host listed for one deployment. A malformed
 * listing fails closed: the engine does not guess which key the host meant.
 */
function snapshotCredentialCandidates(value: unknown): CompiledCredentialCandidates {
  const malformed = (): never => { throw new TypeError('authentication.candidates must return a key strategy, a pooled flag and a list of distinct credential candidates'); };
  if (value === null || typeof value !== 'object') malformed();
  const { strategy, pooled, candidates } = value as { readonly [Field in keyof CompiledCredentialCandidates]?: unknown };
  // Copy before validating, so a hole or a getter cannot change what was checked.
  const copy: unknown[] = Array.isArray(candidates) ? Array.from(candidates as unknown[]) : malformed();
  if (!KEY_STRATEGIES.includes(strategy) || typeof pooled !== 'boolean' || (copy.length > 1 && !pooled)) malformed();
  const seen = new Set<string>();
  let ownEnded = false;
  const listed = copy.map((entry): CompiledCredentialCandidate => {
    if (entry === null || typeof entry !== 'object') malformed();
    const { candidateId, healthGeneration, credentialVersion, origin, enabled, authorizer } = entry as { readonly [Field in keyof EnabledCredentialCandidate]?: unknown };
    if (
      typeof candidateId !== 'string' || candidateId.length === 0 || seen.has(candidateId)
      || !Number.isSafeInteger(healthGeneration) || (healthGeneration as number) < 0
      || (credentialVersion !== undefined && (typeof credentialVersion !== 'string' || credentialVersion.length === 0 || credentialVersion.length > 128))
      || !CANDIDATE_ORIGINS.includes(origin) || (origin === 'workspace' && ownEnded)
      || typeof enabled !== 'boolean' || (enabled && typeof authorizer !== 'function')
    ) malformed();
    seen.add(candidateId as string);
    ownEnded ||= origin !== 'workspace';
    const identity = { candidateId, healthGeneration, origin,
      ...(credentialVersion === undefined ? {} : { credentialVersion }),
    } as Pick<CompiledCredentialCandidate, 'candidateId' | 'healthGeneration' | 'origin' | 'credentialVersion'>;
    return Object.freeze(enabled === true
      ? { ...identity, enabled, authorizer: captureMethod(entry as object, authorizer as EnabledCredentialCandidate['authorizer'], 'credential candidate.authorizer') }
      : { ...identity, enabled: false as const });
  });
  return Object.freeze({ strategy, pooled, candidates: Object.freeze(listed) } as CompiledCredentialCandidates);
}

/** One listed key as the resolver a compiled route signs with. */
function candidateAuthentication(candidate: EnabledCredentialCandidate): CompiledAuthenticationResolver {
  return { resolve: (_identity, operation) => candidate.authorizer(operation), isReady: () => true };
}

/**
 * A resolver that asks which key signs only when its route signs a request.
 * A follow-up turn's retry in place picks its key again, so each signing asks
 * again, and a key's authorizer is resolved once for as long as it signs.
 */
function firstSigningAuthentication(candidate: () => EnabledCredentialCandidate): CompiledAuthenticationResolver {
  return {
    resolve: (_identity, operation) => {
      let signing: { readonly key: EnabledCredentialCandidate; readonly authorize: ReturnType<EnabledCredentialCandidate['authorizer']> } | undefined;
      return (request, context) => {
        const key = candidate();
        if (signing?.key !== key) signing = { key, authorize: key.authorizer(operation) };
        return signing.authorize(request, context);
      };
    },
    isReady: () => true,
  };
}

/**
 * How many `rotate` positions one engine remembers. This is a memory bound,
 * not routing policy: a pool whose position was dropped starts again at its
 * first key.
 */
export const ROTATE_CURSOR_LIMIT = 4096;

// What one call has learned about its provider keys. It rides on the call's
// context under a private symbol, so every copy of that context shares it.
const REQUEST_CREDENTIALS = Symbol('request credentials');

interface ContinuationCredentialPin {
  readonly deploymentId: string;
  readonly credentialAffinity?: string;
  /** The locally resolved candidate for the opaque persisted pin. */
  readonly candidateId?: string;
}

function sameCredentialPin(left: ContinuationCredentialPin | undefined, right: ContinuationCredentialPin | undefined): boolean {
  return left?.deploymentId === right?.deploymentId && left?.credentialAffinity === right?.credentialAffinity;
}

async function keyAffinity(deployment: CompiledDeployment, key: CompiledCredentialCandidate): Promise<string> {
  const { kind, reference } = deployment.credentialResolverRef;
  const payload = JSON.stringify([
    'provider-continuation-credential.v1',
    deployment.deploymentId, kind, reference, key.origin, key.candidateId, key.healthGeneration, key.credentialVersion ?? null,
  ]);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload)));
  return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function leaseCredentialPin(lease: ProviderContinuationLease): ContinuationCredentialPin {
  return {
    deploymentId: (lease.nativeWitness?.dispatchTarget ?? lease.target).originDeploymentId,
    ...(lease.credentialAffinity === undefined ? {} : { credentialAffinity: lease.credentialAffinity }),
  };
}

interface RequestCredentials {
  /** One listing per deployment, so readiness, admission and the walk cannot disagree if the pool is edited mid-call. */
  readonly listings: Map<string, CompiledCredentialCandidates>;
  /** Where the call's `rotate` turn starts in each pool it took one from, so the whole call starts on one key. */
  readonly starts: Map<string, number>;
  /** The order the call's turn gave each pool's keys, so every Group it walks keeps it whatever the keys' health becomes. */
  readonly turns: Map<string, readonly string[]>;
  /** The keys the call has signed with on each pooled deployment, so no Group it walks tries one of them twice. */
  readonly tried: Map<string, Set<string>>;
  /** Last successful signing on each deployment; published only when that deployment serves. */
  readonly signed: Map<string, { readonly key: CompiledServingKey; readonly credentialAffinity?: string }>;
  continuation?: ContinuationCredentialPin;
}

/** What a call's key listing reads from its context: the exclusion, the scope and the call's memo. */
interface CredentialContext {
  readonly providerConfinement?: readonly ProviderConfinementLayer[];
  readonly providerOrder?: readonly string[];
  readonly excludedProviders?: readonly string[];
  readonly excludedDeployments?: readonly string[];
  readonly credentialScope?: string;
  readonly [REQUEST_CREDENTIALS]?: RequestCredentials;
}

function snapshotCredentialScope(value: unknown): string | undefined {
  if (value !== undefined && typeof value !== 'string') throw new TypeError('credentialScope must be a string');
  return value;
}

/**
 * A call without an execution snapshot (Batch, Files) reads its exclusion,
 * confinement and key scope once here, into a fresh per-call key memo.
 */
function snapshotCallCredentials(context: CompiledBatchContext | undefined): CredentialContext {
  const excludedProviders = snapshotExcludedProviders(context?.excludedProviders);
  const providerConfinement = snapshotProviderConfinement(context?.providerConfinement);
  const order = snapshotProviderOrder(context?.providerOrder);
  const credentialScope = snapshotCredentialScope(context?.credentialScope);
  context?.signal?.throwIfAborted();
  return {
    ...(providerConfinement === undefined ? {} : { providerConfinement }),
    ...(order === undefined ? {} : { providerOrder: order }),
    ...(excludedProviders === undefined ? {} : { excludedProviders }),
    ...(credentialScope === undefined ? {} : { credentialScope }),
    [REQUEST_CREDENTIALS]: { listings: new Map(), starts: new Map(), turns: new Map(), tried: new Map(), signed: new Map() },
  };
}

/** A caller's order, read once and checked against the provider id grammar. */
function snapshotProviderOrder(value: readonly string[] | undefined): readonly string[] | undefined {
  return value === undefined ? undefined : providerOrder(value);
}

function snapshotExecutionContext(context: CompiledExecutionContext): CompiledExecutionContext {
  const { exposureScope: scope, excludedProviders, excludedDeployments, providerConfinement, providerOrder: callerOrder, credentialScope, secrets, ...rest } = context;
  const confinement = snapshotProviderConfinement(providerConfinement);
  const order = snapshotProviderOrder(callerOrder);
  const excluded = snapshotExcludedProviders(excludedProviders);
  const excludedMembers = snapshotExcludedDeployments(excludedDeployments);
  const credentials = snapshotCredentialScope(credentialScope);
  const memo: CredentialContext = { [REQUEST_CREDENTIALS]: { listings: new Map(), starts: new Map(), turns: new Map(), tried: new Map(), signed: new Map() } };
  return {
    ...rest,
    ...memo,
    ...(confinement === undefined ? {} : { providerConfinement: confinement }),
    ...(order === undefined ? {} : { providerOrder: order }),
    ...(credentials === undefined ? {} : { credentialScope: credentials }),
    ...(scope === undefined ? {} : {
      exposureScope: scope.kind === 'unrestricted' ? Object.freeze({ kind: 'unrestricted' }) : Object.freeze({ kind: 'models', publicModelIds: Object.freeze([...scope.publicModelIds]) }),
    }),
    ...(excluded === undefined ? {} : { excludedProviders: excluded }),
    ...(excludedMembers === undefined ? {} : { excludedDeployments: excludedMembers }),
    ...(secrets === undefined ? {} : { secrets: Object.freeze({
      resolve: captureMethod(secrets, secrets.resolve, 'call sensitive value resolver.resolve'),
    }) }),
  };
}

export type { CompiledServingSelection } from './serving-selection.js';
/** Private execution identity and selection evidence, kept outside public bodies. */
export interface CompiledDeploymentServingReceipt {
  readonly kind?: undefined;
  /** Descriptive attribution only; never authorizes a key pin. */
  readonly providerKey?: CompiledServingKey;
  readonly authority: {
    readonly tenantId: string;
    readonly configurationRevision: string;
    readonly configurationContentDigest: string;
  };
  readonly root: {
    readonly groupId: string;
    readonly clientDialectId: string;
    readonly publicModelId: string;
  };
  readonly serving: {
    /** The ModelGroup that selected the serving group, when one was addressed. */
    readonly modelGroupId?: string;
    readonly groupId: string;
    readonly deploymentId: string;
    /** Proof of the exact credential that served, for retained continuations only. */
    readonly credentialAffinity?: string;
    readonly selection?: CompiledServingSelection;
  };
}

export interface CompiledProviderManagedServingReceipt {
  readonly kind: 'provider-managed';
  readonly providerKey?: CompiledServingKey;
  readonly authority: CompiledDeploymentServingReceipt['authority'];
  readonly root: CompiledDeploymentServingReceipt['root'];
  readonly dispatch: {
    readonly groupId: string;
    readonly deploymentId: string;
    readonly modelGroupId?: string;
  };
  readonly serving: {
    readonly provider: string;
    readonly model: string;
    readonly selection?: CompiledServingSelection;
  };
}
export type CompiledServingReceipt = CompiledDeploymentServingReceipt | CompiledProviderManagedServingReceipt;

/**
 * One ModelGroup candidate's admission for a request. A refusal carries a
 * closed `code` a log may keep, and operator-only `reason` text.
 */
export interface CompiledModelGroupAdmission {
  readonly modelId: string;
  readonly groupId: string;
  readonly admitted: boolean;
  readonly code?: string;
  readonly reason?: string;
}

export interface CompiledGroupMember {
  readonly deploymentId: string;
  readonly binding: CompiledAdapterBinding;
}

/** Conservative client settings from admitted authority, shared by every serving member. */
export interface CompiledClientProfile {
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
  readonly nativeOperationId: string;
  /** Sealed continuation semantics of the selected target operation. */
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

/** The token count at which a client should compact: 55 percent of the context window, rounded down. */
export function autoCompactTokenLimit(contextWindowTokens: number): number {
  return Math.floor(contextWindowTokens * 55 / 100);
}

/** Project reviewed model/dialect entries onto the two public discovery views. */
export function compiledDiscoveryRows<E extends Pick<CompiledGroupInventory, 'publicModelId' | 'clientDialectId' | 'available' | 'contextWindowTokens' | 'readyProviderIds'>, B>(
  entries: readonly E[], batchCapabilities: (entry: E) => readonly B[],
) {
  const rows = entries.map((entry) => {
    const window = entry.contextWindowTokens;
    const native_batch = batchCapabilities(entry);
    return {
      data: {
        id: entry.publicModelId, object: 'model' as const, created: 0, owned_by: 'tokedex', client_dialect_id: entry.clientDialectId,
        native_batch, ...(window === undefined ? {} : { context_window: window, max_input_tokens: window }),
        ...(entry.readyProviderIds === undefined ? {} : { provider_ids: entry.readyProviderIds }),
      },
      profile: {
        slug: entry.publicModelId, display_name: entry.publicModelId, description: 'Tokedex compiled model',
        supported_in_api: true, visibility: 'list', client_dialect_id: entry.clientDialectId, available: entry.available,
        native_batch, ...(window === undefined ? {} : { context_window: window, max_context_window: window, auto_compact_token_limit: autoCompactTokenLimit(window) }),
      },
    };
  });
  return { object: 'list' as const, data: rows.map((row) => row.data), models: rows.map((row) => row.profile) };
}

// Reasoning efforts from least to most, so every SDK lists a provider's the same way.
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
function effortOrder(left: string, right: string): number {
  const rank = (effort: string): number => { const index = EFFORT_ORDER.indexOf(effort); return index === -1 ? EFFORT_ORDER.length : index; };
  return rank(left) - rank(right) || (left < right ? -1 : left > right ? 1 : 0);
}

/** How a model picks among its providers, as a model's details state it. */
export interface CompiledModelRouting {
  readonly strategy: string;
  /** Whether the catalogue or the operator chose the strategy. */
  readonly setBy: 'catalogue' | 'operator';
  /** The providers in member order, for an ordered strategy. */
  readonly order?: readonly string[];
}

/** One provider behind a model, as `GET /v1/models/{id}` lists it. */
export interface CompiledModelProvider {
  readonly id: string;
  readonly client_dialect_ids: readonly string[];
  readonly upstream_model_id: string;
  readonly context_window?: number;
  readonly max_output_tokens?: number;
  readonly reasoning_efforts: readonly string[];
  readonly native_batch: boolean;
  readonly price?: Readonly<Record<string, unknown>>;
}

/**
 * How a Group picks a provider, for a model's details. The catalogue authors
 * In order (`routing.ordered.v1`) for its multi-member Groups, and an
 * operator's provider order compiles to it too, so the strategy alone never
 * says who chose it: `setBy` is `operator` only when the host holds an
 * operator routing edit for the Group. An ordered Group lists its providers
 * in member order among those ready for the caller, whoever set it.
 */
export function compiledModelRouting(
  routingStrategyId: string,
  deploymentIds: readonly string[],
  profiles: readonly CompiledDeploymentProfile[],
  setBy: CompiledModelRouting['setBy'] = 'catalogue',
): CompiledModelRouting {
  if (routingStrategyId !== 'routing.ordered.v1') return Object.freeze({ strategy: routingStrategyId, setBy });
  const providers = new Map(profiles.filter((profile) => profile.ready).map((profile) => [profile.deploymentId, profile.providerId]));
  const order = [...new Set(deploymentIds.flatMap((deploymentId) => providers.get(deploymentId) ?? []))];
  return Object.freeze({ strategy: routingStrategyId, setBy, order: Object.freeze(order) });
}

/**
 * The providers a caller can be routed to for a model, across its APIs, each
 * with the catalogue facts it is listed by, and how the model picks among
 * them. `profiles` come from `deploymentProfiles` under the caller's scope;
 * `price` names a deployment's price when the host knows one.
 */
export function compiledModelDetail(
  publicModelId: string,
  profiles: readonly CompiledDeploymentProfile[],
  routing: CompiledModelRouting | undefined,
  price?: (profile: CompiledDeploymentProfile) => Readonly<Record<string, unknown>> | undefined,
): { readonly routing?: { readonly strategy: string; readonly set_by: 'catalogue' | 'operator'; readonly order?: readonly string[] }; readonly providers: readonly CompiledModelProvider[] } {
  const byProvider = new Map<string, CompiledDeploymentProfile[]>();
  for (const profile of profiles) {
    if (!profile.ready || !profile.groups.some((group) => group.publicModelId === publicModelId)) continue;
    byProvider.set(profile.providerId, [...(byProvider.get(profile.providerId) ?? []), profile]);
  }
  const providers = [...byProvider.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([id, served]) => {
    const first = served[0]!;
    const window = largestKnown(served.map((profile) => profile.contextWindowTokens));
    const output = largestKnown(served.map((profile) => profile.maxOutputTokens));
    const priced = price?.(first);
    return Object.freeze({
      id,
      client_dialect_ids: Object.freeze([...new Set(served.flatMap((profile) => profile.groups
        .filter((group) => group.publicModelId === publicModelId).map((group) => group.clientDialectId)))].sort()),
      upstream_model_id: first.upstreamModelId,
      ...(window === undefined ? {} : { context_window: window }),
      ...(output === undefined ? {} : { max_output_tokens: output }),
      reasoning_efforts: Object.freeze([...new Set(served.flatMap((profile) => profile.reasoningEfforts))].sort(effortOrder)),
      native_batch: served.some((profile) => profile.nativeBatch),
      ...(priced === undefined ? {} : { price: priced }),
    });
  });
  return Object.freeze({
    ...(routing === undefined ? {} : { routing: Object.freeze({ strategy: routing.strategy, set_by: routing.setBy, ...(routing.order === undefined ? {} : { order: routing.order }) }) }),
    providers: Object.freeze(providers),
  });
}

/** A Gemini API `Model`, as Google's `models.list` and `models.get` return it. */
export interface CompiledGoogleModel {
  readonly name: string;
  readonly baseModelId: string;
  readonly displayName: string;
  readonly description: string;
  readonly inputTokenLimit?: number;
  readonly outputTokenLimit?: number;
  readonly supportedGenerationMethods: readonly string[];
}

/**
 * Project model entries onto Gemini API `Model`s. `servedRoutes` names the
 * Google URL routes (`/models/{model}:{method}`) a host serves for an entry,
 * whose verbs are its generation methods; an entry served by none is left
 * out. Limits come only from the catalogue: the context window as the input
 * limit, as `compiledDiscoveryRows` reports it, and the members' largest
 * output maximum, each omitted when unknown. `thinking` is left out: the
 * client profile lists the reasoning values a request may set, which does not
 * say whether the model thinks.
 */
export function compiledGoogleModels<E extends Pick<CompiledGroupInventory, 'publicModelId' | 'contextWindowTokens' | 'clientProfile'>>(
  entries: readonly E[], servedRoutes: (entry: E) => readonly { readonly route: { readonly suffix: string } }[],
  description = 'Tokedex compiled model',
): readonly CompiledGoogleModel[] {
  return entries.flatMap((entry) => {
    const methods = [...new Set(servedRoutes(entry).flatMap(({ route }) => route.suffix.startsWith(':') ? [route.suffix.slice(1)] : []))];
    if (methods.length === 0) return [];
    const input = entry.contextWindowTokens;
    const output = entry.clientProfile?.maxOutputTokens;
    return [{
      name: `models/${entry.publicModelId}`, baseModelId: entry.publicModelId,
      displayName: entry.publicModelId, description,
      ...(input === undefined ? {} : { inputTokenLimit: input }),
      ...(output === undefined ? {} : { outputTokenLimit: output }),
      supportedGenerationMethods: methods,
    }];
  });
}

/** Immutable root authority admitted with every compiled Group set, including an empty set. */
export interface CompiledConfigurationIdentity {
  readonly tenantId: string;
  readonly configurationRevision: string;
  readonly configurationContentDigest: string;
}

interface ApprovedCompiledGroup {
  readonly configurationRevision: string;
  readonly tenantId: string;
  readonly group: CompiledDeploymentGroup;
  readonly projection: TrustedProjectionImplementation;
  readonly members: readonly CompiledGroupMember[];
  /**
   * The compiler embeds just the behavior definitions and domains selected by
   * this sealed configuration.  Keep them private with the admitted Group so
   * request admission cannot be changed by mutating a discovery handle.
   */
  readonly providerManagedFallback: ReturnType<typeof admitProviderManagedFallback>;
  readonly behaviorContracts: ReadonlyMap<string, BehaviorContractDefinition>;
  readonly parameterDomains: ReadonlyMap<string, ParameterDomainDefinition>;
}

const APPROVED_GROUPS = new WeakMap<CompiledPublicGroup, ApprovedCompiledGroup>();

interface ApprovedModelGroup {
  readonly modelGroup: CompiledModelGroup;
  /** No authored provider intersection has an endpoint, independently of numeric facts. */
  readonly providerConfined: boolean;
  readonly dialect: CompiledModelGroup['clientDialects'][number];
  /** Admitted candidate Groups in authored member order. */
  readonly candidates: readonly CompiledPublicGroup[];
  readonly tree: StrategyTree;
  /** The ranking a request without a reasoning effort uses. */
  readonly selection: StrategyTreeEvaluation<StrategyTreeMember>;
  /** Present when a member ranks at the request's effort; `selection` is then its best-effort ranking. */
  readonly efforts?: EffortRankings<StrategyTreeMember>;
  readonly strategyErrors?: readonly StrategyTreeError[];
}

const APPROVED_MODEL_GROUPS = new WeakMap<CompiledPublicModelGroup, ApprovedModelGroup>();

const FOREIGN_MEMBERS = new WeakMap<CompiledPublicModelGroup, Pick<CompiledModelGroupInventory, 'foreignMembers' | 'foreignCandidates'>>();

/** The current configuration of each engine and engine facade this module built. */
const ENGINE_CONFIGURATIONS = new WeakMap<object, () => CompiledGroupConfiguration>();

/** Let `createEngine`'s facade name its engine as the owner of foreign members. */
export function bindEngineFacade(facade: object, engine: CompiledGroupEngine): void {
  const configuration = ENGINE_CONFIGURATIONS.get(engine);
  if (configuration === undefined) throw new CompiledGroupError('engine facade names an unknown engine');
  ENGINE_CONFIGURATIONS.set(facade, configuration);
}

/** Some ranking holds a member at a score. */
function hasQualifyingMember(approved: ApprovedModelGroup): boolean {
  return approved.efforts === undefined ? approved.selection.ranked.length > 0 : approved.efforts.scored.length > 0;
}

interface RequestRanking {
  readonly selection: StrategyTreeEvaluation<StrategyTreeMember>;
  /** The effort its ranking chose for a candidate, which its request must carry. */
  readonly sends?: ReadonlyMap<string, ReasoningEffort>;
  /** Candidates ranked at a score whose effort the router did not set. */
  readonly notes?: ReadonlySet<string>;
}

function fromRanking(ranking: EffortRanking<StrategyTreeMember>): RequestRanking {
  return { selection: ranking.selection, sends: new Map(ranking.sends.map((entry) => [entry.modelId, entry.effort])), notes: new Set(ranking.notes) };
}

/**
 * The ranking a request uses. An AA effort selects its own ranking, `none`
 * the scores measured with reasoning off, and any other effort only the
 * members that do not rank by effort. Without an effort each model ranks at
 * its best accepted effort, which is sent, unless the request runs at the
 * provider's default effort: when it carries another reasoning control, or
 * when a candidate replays a native request unchanged. The codec that
 * preserved such a request states that default.
 *
 * `budgetDropped` names the candidates whose best-effort preparation drops
 * the request's manual thinking budget. The budget does not reach them, so
 * unless they replay the native request they rank at their best accepted
 * effort, as without an effort; the request's other controls still go
 * through admission.
 *
 * `effortDropped`, present only when no member ranked in a stated effort's
 * slot can serve it, names the candidates whose best-effort preparation drops
 * that effort. They rank at their best accepted effort, as without one.
 */
function requestRanking(handle: CompiledPublicModelGroup, approved: ApprovedModelGroup, request: CanonicalResponseRequest, pinned: string | undefined, budgetDropped: ReadonlySet<string>, effortDropped: ReadonlySet<string> | undefined): RequestRanking {
  const efforts = approved.efforts;
  if (efforts === undefined) return { selection: approved.selection };
  const requested = request.reasoning?.effort;
  let ranking: EffortRanking<StrategyTreeMember>;
  if (requested != null) {
    const slot = statedEffortSlot(efforts, requested);
    ranking = effortDropped === undefined || effortDropped.size === 0 ? slot.ranking
      : rankEffortTable(approved.tree, approved.modelGroup.models, efforts.table, (modelId) => effortDropped.has(modelId) ? { kind: 'best' } : slot.basis, approved.selection.explanation.strategy);
  } else {
    const nativeDefault = compiledNativeDefaultReasoningEffort(request);
    const replays = (modelId: string) => nativeDefault !== undefined
      && approved.candidates.some((candidate) => candidate.group.canonicalModelId === modelId && sameProtocolTarget(candidate, singleWireOperation(candidate.group)));
    const basis = (modelId: string): EffortBasis => budgetDropped.has(modelId) && !replays(modelId) ? { kind: 'best' }
      : hasReasoningControl(request) ? { kind: 'default', effort: replays(modelId) ? nativeDefault : undefined }
      : replays(modelId) ? { kind: 'default', effort: nativeDefault } : { kind: 'best' };
    ranking = !hasReasoningControl(request) && !approved.modelGroup.models.some((member) => replays(member.modelId)) ? efforts.best
      : rankEffortTable(approved.tree, approved.modelGroup.models, efforts.table, basis, approved.selection.explanation.strategy);
  }
  // The group exists, so a slot no member qualifies for is the request's to
  // change; a continuation stays on its pinned candidate instead, unless the
  // request requires an off score or the strategy filters out the pinned model.
  // With no effort offered there is no list to name.
  const filtered = approved.tree.strategy.pipeline.some((step) => 'filter' in step);
  if (pinned === undefined ? ranking.selection.ranked.length === 0
    : (filtered || requested === 'none') && !ranking.selection.ranked.some((member) => member.modelId === pinned)) {
    throw effortSlotRefusal(handle, efforts, request, pinned === undefined ? undefined : `the continued member ${pinned} fails the strategy filter there`);
  }
  return fromRanking(ranking);
}

/** The ranking a stated effort selects, and the basis each effort-aware member ranks on in it. */
function statedEffortSlot(efforts: EffortRankings<StrategyTreeMember>, requested: NonNullable<NonNullable<CanonicalResponseRequest['reasoning']>['effort']>): { readonly ranking: EffortRanking<StrategyTreeMember>; readonly basis: EffortBasis } {
  if (requested === 'none') return { ranking: efforts.disabled, basis: { kind: 'disabled' } };
  const labelled = efforts.byEffort.find((entry) => entry.effort === requested);
  return labelled === undefined ? { ranking: efforts.other, basis: { kind: 'effort' } } : { ranking: labelled.ranking, basis: { kind: 'effort', effort: labelled.effort } };
}

/** The request's reasoning slot has no member that can serve it; the caller is told the efforts the group offers. */
function effortSlotRefusal(handle: CompiledPublicModelGroup, efforts: EffortRankings<StrategyTreeMember>, request: CanonicalResponseRequest, why?: string): CompiledGroupError {
  return new CompiledGroupError(`ModelGroup ${handle.modelGroupId} ranks no member for the request's reasoning${why === undefined ? '' : `: ${why}`}`, {
    kind: 'UnsupportedRequest', publicReason: 'reasoning-effort-value-unadmitted',
    ...(efforts.offered.length === 0 ? {} : { publicValues: efforts.offered }), publicFieldOmitted: request.reasoning?.effort == null,
  });
}

/** A member refused only for the reasoning effort or its off switch, which define the request's slot. */
function effortSlotAdmissionRefusal(error: unknown): boolean {
  return error instanceof CompiledGroupError
    && (error.publicReason === 'reasoning-effort-unadmitted' || error.publicReason === 'reasoning-effort-value-unadmitted');
}

/**
 * The candidate's projected request carrying the effort its ranking chose,
 * which member admission may refuse but never drop. A request still replayed
 * from its native body cannot carry a changed effort, so it is refused. A
 * candidate ranked at a score whose effort the router did not set is marked
 * for the informational disclosure.
 */
function withRankedEffort(request: CanonicalResponseRequest, ranking: RequestRanking, modelId: string): CanonicalResponseRequest {
  const effort = ranking.sends?.get(modelId);
  if (effort === undefined) {
    if (ranking.notes?.has(modelId) !== true) return request;
    const noted = carryRequestAdmission(request, { ...request });
    EFFORT_NOT_SET_BY_ROUTER.add(noted);
    return noted;
  }
  if (nativeRequestPreservationCapability(request) !== undefined) throw unsupportedRequestError('the ranked reasoning effort cannot preserve the native request');
  const prepared = carryRequestAdmission(request, { ...request, reasoning: { ...request.reasoning, effort } });
  REASONING_CONTROL_ORIGIN.set(prepared, 'group-default');
  EFFORT_SELECTED_BY_ROUTER.set(prepared, effort);
  return prepared;
}

/** Requests carrying the effort their ModelGroup ranking chose, in place of the request's own or its absence. */
const EFFORT_SELECTED_BY_ROUTER = new WeakMap<object, ReasoningEffort>();

/** Informational, never a degradation, like the note below: a strict request is served with it. */
function effortSelectedByRouterIssue(effort: ReasoningEffort): FidelityIssue {
  return {
    code: 'router.reasoning_effort.selected',
    path: '$.reasoning.effort',
    feature: 'reasoning effort',
    fidelity: 'native',
    reason: `effort selected by router: the ModelGroup sent ${effort}, the effort this model ranked at, in place of the request's effort or its absence`,
  };
}

/** Requests a ModelGroup ranked at a score whose reasoning effort the router left to the request or the provider. */
const EFFORT_NOT_SET_BY_ROUTER = new WeakSet<object>();

/** Informational, never a degradation: it lowers no fidelity, so a strict request is not refused for it. */
const EFFORT_NOT_SET_BY_ROUTER_ISSUE: FidelityIssue = Object.freeze({
  code: 'router.reasoning_effort.not_set',
  path: '$.reasoning.effort',
  feature: 'reasoning effort',
  fidelity: 'native',
  reason: 'effort not set by router: the ModelGroup ranked this model at a score measured without the effort it runs at being set by the router',
});

function deepFreeze<Value>(value: Value, seen = new WeakSet<object>()): Value {
  if (value !== null && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const child of Object.values(value)) deepFreeze(child, seen);
    Object.freeze(value);
  }
  return value;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function addressKey(address: CompiledPublicAddress): string {
  return [
    address.tenantId,
    address.clientDialectId,
    address.publicModelId,
  ].join('\0');
}

function groupAddress(tenantId: string, group: CompiledDeploymentGroup): CompiledPublicAddress {
  return {
    tenantId,
    clientDialectId: group.clientDialectId,
    publicModelId: group.publicModelId,
  };
}

function groupContextWindowTokens(group: CompiledPublicGroup): number | undefined {
  const windows = (APPROVED_GROUPS.get(group)?.members ?? []).map((member) => member.binding.deployment.limits.contextWindowTokens);
  return largestKnown(windows);
}

function sharedValues<Value>(sets: readonly (readonly Value[])[]): readonly Value[] {
  return Object.freeze([...new Set(sets[0] ?? [])].filter((value) => sets.every((values) => values.includes(value))));
}

function clientEffortValues(values: readonly string[], clientDialectId: string, providerHosted: boolean): readonly string[] {
  // Messages expresses `none` through disabled thinking. It has no field value for `minimal`.
  return providerHosted && clientDialectId === 'anthropic.messages'
    ? Object.freeze(values.filter((value) => value !== 'minimal'))
    : values;
}

function smallestKnown(values: readonly (number | undefined)[]): number | undefined {
  return values.length === 0 || values.some((value) => value === undefined) ? undefined : Math.min(...values as number[]);
}

/** The reasoning efforts one deployment's bound operation admits within its Group's own operation. */
function deploymentEfforts(approved: ApprovedCompiledGroup, slice: CompiledGroupOperation, deployment: CompiledDeployment, operation: CompiledDeployment['operations'][number] | undefined): readonly string[] {
  if (operation === undefined) return [];
  const values = (bindings: readonly BehaviorContractBinding[]): readonly string[] => sharedValues(bindings
    .flatMap((binding) => binding.parameterBindings)
    .filter((binding) => binding.parameterId === 'reasoning.effort')
    .map((binding) => {
      const domain = approved.parameterDomains.get(binding.parameterDomainId)?.domain;
      return domain?.kind === 'enum' ? domain.values.filter((value): value is string => typeof value === 'string') : [];
    }));
  const ceiling = slice.effectiveBehaviorBindings;
  const efforts = sharedValues([values(ceiling), values(operation.effectiveBehaviorBindings)]);
  if (operation.providerDialectId !== 'anthropic.messages') return efforts;
  const acceptsOff = deploymentMessagesWire(deployment).disabledThinking === 'accepted'
    && pairedBehaviorBindings(ceiling, operation.effectiveBehaviorBindings).some((binding) =>
      approved.behaviorContracts.get(binding.behaviorContractId)?.capabilityId === 'reasoning.control');
  return [...(acceptsOff ? ['none'] : []), ...efforts.filter((value) => value !== 'none')];
}

// A Group advertises what its most capable member serves: a request over a
// member's output maximum is not admitted to it, and one too long for its
// window runs only on members it fits. A member with no reviewed limit cannot
// be filtered, so the Group then advertises none.
function largestKnown(values: readonly (number | undefined)[]): number | undefined {
  return values.length === 0 || values.some((value) => value === undefined) ? undefined : Math.max(...values as number[]);
}

/** A handle's approval is set once and frozen, so its profile is computed once. */
const CLIENT_PROFILES = new WeakMap<CompiledPublicGroup, CompiledClientProfile>();

function groupClientProfile(group: CompiledPublicGroup, readyMembers?: readonly CompiledGroupMember[]): CompiledClientProfile {
  const members = APPROVED_GROUPS.get(group)!.members;
  const slice = singleWireOperation(group.group);
  if (readyMembers?.length && readyMembers.length !== members.length) return computedGroupClientProfile(group, slice, readyMembers);
  let profile = CLIENT_PROFILES.get(group);
  if (profile === undefined) CLIENT_PROFILES.set(group, profile = computedGroupClientProfile(group, slice, members));
  if (readyMembers?.length !== 0 || (profile.toolNamespaceModes === undefined && profile.supportsScopedChatCaching === undefined)) return profile;
  const { toolNamespaceModes: _modes, supportsScopedChatCaching: _cacheKey, ...rest } = profile;
  return Object.freeze(rest);
}

function toolNamespaceProfile(modes: readonly FidelityPolicy[]): Pick<CompiledClientProfile, 'toolNamespaceModes'> {
  return modes.length === 0 ? {} : { toolNamespaceModes: Object.freeze(modes) };
}

function groupToolNamespaceModes(group: CompiledPublicGroup, operation: CompiledGroupOperation, members: readonly CompiledGroupMember[]): readonly FidelityPolicy[] {
  if (group.group.clientDialectId !== 'openai.responses') return [];
  const decision = toolProjectionDecision(operation, 'operational.tool-namespace');
  const native = sameProtocolTarget(group, operation) && decision === undefined;
  if (!native && decision === undefined) return [];
  const capabilityId = native ? 'tools.namespace' : 'tools.function-roundtrip';
  const { behaviorContracts } = APPROVED_GROUPS.get(group)!;
  const contractIds = new Set(operation.effectiveBehaviorBindings.filter(({ behaviorContractId }) => (
    behaviorContracts.get(behaviorContractId)?.capabilityId === capabilityId
  )).map(({ behaviorContractId }) => behaviorContractId));
  if (contractIds.size === 0) return [];
  const admissions = members.flatMap(({ binding: { deployment } }) => {
    const target = deployment.operations.find(({ operationId }) => operationId === operation.operationId)!;
    return target.effectiveBehaviorBindings.some(({ behaviorContractId }) => contractIds.has(behaviorContractId))
      ? [memberFidelityAdmission(target.fidelityAdmission, group.group.projectionContract.fidelityCeiling)] : [];
  });
  return operation.fidelityAdmission.requestModes.filter((mode) => (native || mode === 'best_effort') && admissions.some((admission) => (
    admission.requestModes.includes(mode) && (decision === undefined || admission.degradationDecisions.some((memberDecision) => sameJson(memberDecision, decision)))
  )));
}

function computedGroupClientProfile(group: CompiledPublicGroup, operation: CompiledGroupOperation, profileMembers: readonly CompiledGroupMember[]): CompiledClientProfile {
  const approved = APPROVED_GROUPS.get(group)!;
  const parameterValues = (bindings: readonly BehaviorContractBinding[], parameterId: string): readonly string[] => sharedValues(bindings
    .flatMap((binding) => binding.parameterBindings)
    .filter((binding) => binding.parameterId === parameterId)
    .map((binding) => {
      const domain = approved.parameterDomains.get(binding.parameterDomainId)?.domain;
      return domain?.kind === 'enum' ? domain.values.filter((value): value is string => typeof value === 'string') : [];
    }));
  const members = profileMembers.map((member) => member.binding.deployment);
  const sharedParameterValues = (parameterId: string): readonly string[] => sharedValues([
    parameterValues(operation.effectiveBehaviorBindings, parameterId),
    ...members.map((member) => parameterValues(member.operations.find((entry) => entry.operationId === operation.operationId)!.effectiveBehaviorBindings, parameterId)),
  ]);
  const contextWindowTokens = largestKnown(members.map((member) => member.limits.contextWindowTokens));
  const maxOutputTokens = largestKnown(members.map((member) => member.limits.maxOutputTokens));
  const operations = members.map((member) => member.operations.find((entry) => entry.operationId === operation.operationId)!);
  const toolOperations = group.group.capabilities.includes('tools.function-roundtrip')
    ? operations.filter((entry) => entry.effectiveBehaviorBindings.some(({ behaviorContractId }) =>
      approved.behaviorContracts.get(behaviorContractId)?.capabilityId === 'tools.function-roundtrip'))
    : [];
  const requiresExplicitToolChoice = toolOperations.length > 0 && toolOperations.every((entry) => entry.requiresExplicitToolChoice);
  const maxToolDefinitions = largestKnown(operations.map((entry) => entry.maxToolDefinitions));
  const routing = group.group.routing;
  // Capability routes select an alternate for file or image input only.
  const noFunctionTools = toolOperations.length === 0
    && !routing.whenUnavailableGroupId && !routing.fallbackRules.length;
  const reasoningSummaries = sharedParameterValues('reasoning.summary');
  // The Group offers every effort some member admits; a request goes only to the members that admit its effort.
  const memberEffortSets = operations.map((entry, index) => deploymentEfforts(approved, operation, members[index]!, entry));
  const memberEfforts = new Set(memberEffortSets.flat());
  const reasoningEfforts = parameterValues(operation.effectiveBehaviorBindings, 'reasoning.effort').filter((effort) => memberEfforts.has(effort));
  if (memberEfforts.has('none') && !reasoningEfforts.includes('none')) reasoningEfforts.unshift('none');
  const sharedEfforts = sharedParameterValues('reasoning.effort');
  // Where members fixed at max narrow the shared efforts to max, a setup's default may pick from what the others share.
  const fixedAtMax = (efforts: readonly string[]) => efforts.length === 1 && efforts[0] === 'max';
  const setupEfforts = fixedAtMax(sharedEfforts) && memberEffortSets.some(fixedAtMax) && !memberEffortSets.every(fixedAtMax)
    ? sharedValues([parameterValues(operation.effectiveBehaviorBindings, 'reasoning.effort'), ...memberEffortSets.filter((efforts) => !fixedAtMax(efforts))])
    : sharedEfforts;
  const providerHosted = profileMembers.some(({ binding }) => approvedProviderHosted(binding));
  const toolSearch = members.every((member) => member.operations.find((entry) => entry.operationId === operation.operationId)!.effectiveBehaviorBindings
    .some(({ behaviorContractId }) => approved.behaviorContracts.get(behaviorContractId)?.capabilityId === 'tools.tool-search'));
  return Object.freeze({
    providerDialectIds: Object.freeze([operation.providerDialectId]),
    ...(noFunctionTools ? { functionTools: false as const } : {}),
    reasoningEfforts: clientEffortValues(reasoningEfforts, group.group.clientDialectId, providerHosted),
    ...(sharedEfforts.length === reasoningEfforts.length ? {} : { sharedReasoningEfforts: clientEffortValues(sharedEfforts, group.group.clientDialectId, providerHosted) }),
    ...(setupEfforts.length === 0 || sameJson(setupEfforts, sharedEfforts) ? {} : { setupReasoningEfforts: clientEffortValues(setupEfforts, group.group.clientDialectId, providerHosted) }),
    reasoningModes: sharedParameterValues('reasoning.mode'),
    ...(reasoningSummaries.length === 0 ? {} : { reasoningSummaries }),
    ...toolNamespaceProfile(groupToolNamespaceModes(group, operation, profileMembers)),
    ...(approved.group.clientDialectId === 'openai.chat-completions' && operation.providerDialectId === 'openai.chat-completions'
      && profileMembers.length > 0 && profileMembers.every(({ binding }) => binding.implementation.supportsScopedChatCaching === true) ? { supportsScopedChatCaching: true as const } : {}),
    ...(toolSearch ? { toolSearch } : {}),
    fidelityModes: Object.freeze([...operation.fidelityAdmission.requestModes]),
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
    ...(maxToolDefinitions === undefined ? {} : { maxToolDefinitions }),
    ...(requiresExplicitToolChoice ? { requiresExplicitToolChoice: true as const } : {}),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  });
}

function scopedRanking(approved: ApprovedModelGroup, membersFor: (group: CompiledPublicGroup) => readonly CompiledGroupMember[]): ApprovedModelGroup {
  const rankings = approved.efforts;
  if (rankings === undefined) return approved;
  const profiles = new Map<string, readonly string[]>();
  for (const group of approved.candidates) {
    const all = APPROVED_GROUPS.get(group)!.members;
    if (all.length < 2) continue;
    const configured = groupClientProfile(group);
    const ready = membersFor(group);
    if (!ready.length || ready.length === all.length) continue;
    const efforts = groupClientProfile(group, ready).reasoningEfforts;
    if (efforts.length !== configured.reasoningEfforts.length) profiles.set(group.group.canonicalModelId, efforts);
  }
  if (!profiles.size) return approved;
  const table = { members: rankings.table.members.map((entry) => {
    const efforts = profiles.get(entry.modelId);
    if (efforts === undefined || entry.scores === undefined) return entry;
    return { ...entry, scores: { ...entry.scores, acceptsEffort: efforts.length > 0,
      labelled: entry.scores.labelled.map((slot) => ({ ...slot, accepted: efforts.includes(slot.effort) })) } };
  }) };
  const groups = new Map(approved.candidates.map((group) => [group.group.canonicalModelId, group]));
  const members = approved.modelGroup.models.filter((member) => table.members.some((entry) => entry.modelId === member.modelId));
  const scoped = rankingsFromTable(approved.tree, members, table, ({ modelId }) => {
    const group = groups.get(modelId);
    return profiles.get(modelId) ?? (group === undefined ? [] : groupClientProfile(group).reasoningEfforts);
  }, approved.selection.explanation.strategy);
  return { ...approved, efforts: scoped, selection: scoped.best.selection };
}

type GroupMembers = (group: CompiledPublicGroup) => readonly CompiledGroupMember[];

// Clients choose an output budget before the router selects an effort. A
// Group's largest member may be unable to serve that effort. Keep the largest
// budget available at each ranked effort, then advertise their shared limit.
function rankedOutputMaximum(group: CompiledPublicGroup, maximum: number | undefined, efforts: ReadonlySet<string>,
  members: readonly CompiledGroupMember[]): number | undefined {
  if (members.length < 2) return maximum;
  const approved = APPROVED_GROUPS.get(group)!;
  const slice = singleWireOperation(group.group);
  const limits = members.map(({ binding: { deployment } }) => ({
    efforts: deploymentEfforts(approved, slice, deployment, deployment.operations.find((op) => op.operationId === slice.operationId)),
    maximum: deployment.limits.maxOutputTokens,
  }));
  for (const effort of efforts) {
    const available = largestKnown(limits.filter((entry) => entry.efforts.includes(effort)).map((entry) => entry.maximum));
    if (available !== undefined && (maximum === undefined || available < maximum)) maximum = available;
  }
  return maximum;
}

// A ModelGroup may send a request to any candidate Group, with no limit filter
// across them, so it keeps the smallest of their advertised limits. A candidate
// refuses output over its own maximum, whatever the others leave unstated.
function modelGroupClientProfile(approved: ApprovedModelGroup, readyProfileFor: (group: CompiledPublicGroup) => CompiledClientProfile | undefined,
  membersFor: GroupMembers): CompiledClientProfile {
  const configured = approved.candidates.map((group) => groupClientProfile(group));
  const ready = new Map<string, CompiledClientProfile>();
  for (const group of approved.candidates) {
    const profile = readyProfileFor(group);
    if (profile !== undefined) ready.set(group.group.canonicalModelId, profile);
  }
  const profiles = ready.size ? [...ready.values()] : configured;
  const allConfigured = approved.candidates.every((group, index) => ready.get(group.group.canonicalModelId) === configured[index]);
  const efforts = approved.efforts;
  const reasoningEfforts = efforts === undefined ? sharedValues(profiles.map((profile) => profile.reasoningEfforts))
    // Unavailable inventory rows retain their configured profile for inspection.
    : ready.size === 0 || allConfigured ? efforts.offered
    : offeredRankingEfforts(efforts, (id, effort) => ready.get(id)?.reasoningEfforts.includes(effort) === true);
  const contextWindowTokens = smallestKnown(profiles.map((profile) => profile.contextWindowTokens));
  const ranked = new Map<string, Set<string>>();
  if (efforts) {
    for (const slot of [efforts.best, efforts.disabled, efforts.other, ...efforts.byEffort.map(({ ranking }) => ranking)]) {
      for (const { modelId, effort } of slot.sends) {
        if (!ranked.has(modelId)) ranked.set(modelId, new Set());
        ranked.get(modelId)!.add(effort);
      }
    }
  }
  const maximums = approved.candidates.map((group, index) => {
    const id = group.group.canonicalModelId;
    const profile = ready.size ? ready.get(id) : configured[index];
    const levels = ranked.get(id);
    return profile && levels ? rankedOutputMaximum(group, profile.maxOutputTokens, levels,
      ready.size ? membersFor(group) : APPROVED_GROUPS.get(group)!.members) : profile?.maxOutputTokens;
  });
  const maxOutputTokens = smallestKnown(maximums.filter((value) => value !== undefined));
  // A text-only candidate cannot supply automatic selection for a different candidate's tools.
  const toolProfiles = profiles.filter((profile) => profile.functionTools !== false);
  const requiresExplicitToolChoice = toolProfiles.length > 0 && toolProfiles.every((profile) => profile.requiresExplicitToolChoice);
  const maxToolDefinitions = largestKnown(profiles.map((profile) => profile.maxToolDefinitions));
  const fidelityModes = sharedValues(profiles.map((profile) => profile.fidelityModes));
  const reasoningSummaries = sharedValues(profiles.map((profile) => profile.reasoningSummaries ?? []));
  return Object.freeze({
    providerDialectIds: Object.freeze([...new Set(profiles.flatMap((profile) => profile.providerDialectIds))]),
    reasoningEfforts,
    reasoningModes: sharedValues(profiles.map((profile) => profile.reasoningModes)),
    ...(reasoningSummaries.length === 0 ? {} : { reasoningSummaries }),
    // Each candidate is admitted on its own, so namespaced tools reach one that takes them.
    ...toolNamespaceProfile(fidelityModes.filter((mode) => [...ready.values()].some((profile) => profile.toolNamespaceModes?.includes(mode)))),
    ...(ready.size > 0 && profiles.every((profile) => profile.supportsScopedChatCaching) ? { supportsScopedChatCaching: true as const } : {}),
    ...(profiles.length > 0 && toolProfiles.length === 0 ? { functionTools: false as const } : {}),
    ...(profiles.every((profile) => profile.toolSearch) ? { toolSearch: true as const } : {}),
    fidelityModes,
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
    ...(maxToolDefinitions === undefined ? {} : { maxToolDefinitions }),
    ...(requiresExplicitToolChoice ? { requiresExplicitToolChoice: true as const } : {}),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  });
}

function exceedsDeploymentOutputMaximum(request: CanonicalResponseRequest, deployment: CompiledDeployment): boolean {
  const maximum = deployment.limits.maxOutputTokens;
  return request.maxOutputTokens != null && maximum !== undefined && request.maxOutputTokens > maximum;
}

function groupRoute(group: CompiledPublicGroup, slice: CompiledGroupOperation, readyMembers?: readonly CompiledGroupMember[], serving = group): CompiledGroupRoute {
  const clientProfile = groupClientProfile(serving, readyMembers);
  const { contextWindowTokens } = clientProfile;
  const providerManagedFallback = APPROVED_GROUPS.get(group)?.providerManagedFallback;
  return Object.freeze({
    providerIds: Object.freeze([...new Set((APPROVED_GROUPS.get(group)?.members ?? []).map((member) => member.binding.deployment.providerId))].sort()),
    ...(group.group.routing.whenUnavailableGroupId === undefined ? {} : { whenUnavailableGroupId: group.group.routing.whenUnavailableGroupId }),
    routingStrategyId: group.group.routingStrategy.routingStrategyId,
    clientProfile,
    configurationRevision: group.configurationRevision,
    configurationContentDigest: group.configurationContentDigest,
    tenantId: group.tenantId,
    groupId: group.group.groupId,
    clientDialectId: group.group.clientDialectId,
    publicModelId: group.group.publicModelId,
    addressable: group.group.addressable !== false,
    semanticOperationId: slice.operationId,
    nativeOperationId: slice.nativeOperationId,
    continuationDomainId: slice.continuationDomainId,
    continuationPolicyId: group.group.continuationPolicyId,
    requestContractId: group.group.projectionContract.requestContractId,
    enabled: group.group.enabled,
    listed: group.group.discovery.listed,
    projectionContractId: group.group.projectionContract.projectionContractId,
    projectionContractVersion: group.group.projectionContract.projectionContractVersion,
    trustedProjectionImplementationId: group.group.projectionContract.trustedImplementationId,
    trustedProjectionImplementationVersion: group.group.projectionContract.trustedImplementationVersion,
    deploymentIds: Object.freeze([...group.deploymentIds]),
    ...(providerManagedFallback?.defaultEnabled || providerManagedFallback?.targetModelIds.length
      ? { providerManagedFallback } : {}),
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
  });
}

function modelGroupRoute(handle: CompiledPublicModelGroup, approved: ApprovedModelGroup,
  readyProfileFor: (group: CompiledPublicGroup) => CompiledClientProfile | undefined = groupClientProfile,
  membersFor: GroupMembers = (group) => APPROVED_GROUPS.get(group)!.members): CompiledModelGroupRoute {
  return Object.freeze({
    clientProfile: modelGroupClientProfile(approved, readyProfileFor, membersFor),
    configurationRevision: handle.configurationRevision,
    configurationContentDigest: handle.configurationContentDigest,
    tenantId: handle.tenantId,
    modelGroupId: handle.modelGroupId,
    ...(approved.modelGroup.candidateCoverage === undefined ? {} : { candidateCoverage: approved.modelGroup.candidateCoverage }),
    clientDialectId: handle.clientDialectId,
    publicModelId: handle.publicModelId,
    enabled: handle.enabled,
    listed: handle.listed,
    strategySource: approved.modelGroup.strategySource,
    strategyExplanation: approved.selection.explanation, strategyExclusions: approved.selection.excluded,
    ...(approved.strategyErrors === undefined ? {} : { strategyErrors: approved.strategyErrors }),
    modelGroupStrategyId: approved.modelGroup.modelGroupStrategy.modelGroupStrategyId,
    modelGroupStrategyVersion: approved.modelGroup.modelGroupStrategy.modelGroupStrategyVersion,
    maxRequestNativeAttempts: approved.modelGroup.maxRequestNativeAttempts,
    fallbackEligibleFailureClasses: approved.modelGroup.fallbackEligibleFailureClasses,
    candidateGroupIds: handle.candidateGroupIds,
    candidates: approved.dialect.candidates,
    capabilities: approved.dialect.capabilities,
    ...(approved.dialect.contextWindowTokens === undefined ? {} : { contextWindowTokens: approved.dialect.contextWindowTokens }),
    ...FOREIGN_MEMBERS.get(handle),
  });
}

function behaviorBindingsWithin(
  selected: readonly BehaviorContractBinding[],
  ceiling: readonly BehaviorContractBinding[],
  domains: ReadonlyMap<string, ParameterDomainDefinition>,
): boolean {
  return selected.every((binding) => {
    const candidate = ceiling.find((value) => value.behaviorContractId === binding.behaviorContractId);
    if (candidate === undefined) return false;
    return binding.parameterBindings.every((parameter) => {
      const ceilingParameter = candidate.parameterBindings.find((value) => value.parameterId === parameter.parameterId);
      const narrower = domains.get(parameter.parameterDomainId);
      const broader = ceilingParameter === undefined ? undefined : domains.get(ceilingParameter.parameterDomainId);
      if (ceilingParameter === undefined || narrower === undefined || broader === undefined || narrower.parameterId !== broader.parameterId) return false;
      return isParameterDomainSubset(narrower.domain, broader.domain);
    });
  });
}

type FidelityAdmission = CompiledGroupOperation['fidelityAdmission'];

/**
 * What one member admits under its Group's projection: its own compiled
 * admission narrowed to the projection's fidelity ceiling, as the compiler
 * narrows it before taking the Group's union.
 */
function memberFidelityAdmission(deployment: FidelityAdmission, ceiling: ProjectionContract['fidelityCeiling']): FidelityAdmission {
  const requestModes = deployment.requestModes.filter((mode) => ceiling.allowedRequestModes.includes(mode));
  const degradationDecisions = requestModes.includes('best_effort')
    ? deployment.degradationDecisions.filter((decision) => ceiling.allowedDegradationIds.includes(decision.degradationId)
      && ceiling.reportCarriers.some((carrier) => carrier.clientDialectId === decision.clientDialectId && carrier.reportCarrierId === decision.reportCarrierId))
    : [];
  const defaultMode = requestModes.includes(deployment.defaultMode) ? deployment.defaultMode : 'strict';
  return { defaultMode, requestModes, degradationDecisions };
}

// Requests whose fidelity mode the Group's default chose, not the caller.
const DEFAULTED_FIDELITY = new WeakSet<object>();

/**
 * What a member serves for this request. A caller who named no mode gets
 * best effort only from a member that defaults to it, and only through its
 * default-eligible decisions; anything else needs the caller to ask for
 * best effort.
 */
function memberAdmissionFor(request: CanonicalResponseRequest, operation: { readonly fidelityAdmission: FidelityAdmission }, ceiling: ProjectionContract['fidelityCeiling']): FidelityAdmission {
  const own = memberFidelityAdmission(operation.fidelityAdmission, ceiling);
  if (!DEFAULTED_FIDELITY.has(request)) return own;
  if (own.defaultMode !== 'best_effort') return { ...own, degradationDecisions: [] };
  return { ...own, degradationDecisions: own.degradationDecisions.filter((decision) => decision.defaultEligible !== false) };
}

/**
 * A Group admits at most what some member admits under its projection: every
 * mode and decision it keeps is one a member admits, and it defaults to best
 * effort only when a member does. A member never narrows another; per request
 * a member that cannot honour the request's degradations is skipped.
 */
function fidelityAdmissionWithinMembers(group: FidelityAdmission, members: readonly FidelityAdmission[]): boolean {
  if (!group.requestModes.includes(group.defaultMode)) return false;
  if (group.defaultMode !== 'strict' && !members.some((member) => member.defaultMode === group.defaultMode)) return false;
  if (group.requestModes.some((mode) => !members.some((member) => member.requestModes.includes(mode)))) return false;
  if (!group.requestModes.includes('best_effort') && group.degradationDecisions.length !== 0) return false;
  return group.degradationDecisions.every((decision) => members.some((member) => member.degradationDecisions.some((candidate) => sameJson(candidate, decision))));
}

function assertBoundOperation(
  group: CompiledDeploymentGroup,
  projection: ProjectionContract,
  binding: CompiledAdapterBinding,
  domains: ReadonlyMap<string, ParameterDomainDefinition>,
): void {
  const operation = binding.deployment.operations.find((candidate) => candidate.operationId === singleWireOperation(group).operationId);
  if (
    operation === undefined
    || operation.providerDialectId !== singleWireOperation(group).providerDialectId
    || operation.nativeOperationId !== singleWireOperation(group).nativeOperationId
    || operation.requestContractId !== singleWireOperation(group).requestContractId
    || operation.responseContractId !== singleWireOperation(group).responseContractId
    || operation.streamContractId !== singleWireOperation(group).streamContractId
    || operation.replayContractId !== singleWireOperation(group).replayContractId
    || operation.replayRetentionMs !== singleWireOperation(group).replayRetentionMs
    || operation.errorContractId !== singleWireOperation(group).errorContractId
    || (operation.continuationDomainId !== singleWireOperation(group).continuationDomainId && !mixesContinuationDomains(singleWireOperation(group).providerDialectId))
    || operation.continuationPolicyId !== group.continuationPolicyId
    || singleWireOperation(group).reviewedDegradationApprovals?.length === 0
    || (singleWireOperation(group).reviewedDegradationApprovals ?? []).some((decision, index, decisions) => (
      decision.operationId !== singleWireOperation(group).operationId
      || decision.clientDialectId !== projection.clientDialectId
      // A decision's identity is its (degradation, dialect, carrier): two
      // members may approve one degradation through different carriers.
      || decisions.slice(0, index).some((candidate) => candidate.degradationId === decision.degradationId && candidate.clientDialectId === decision.clientDialectId && candidate.reportCarrierId === decision.reportCarrierId)
      || (index > 0 && `${decisions[index - 1]!.degradationId}\0${decisions[index - 1]!.clientDialectId}\0${decisions[index - 1]!.reportCarrierId}`
        >= `${decision.degradationId}\0${decision.clientDialectId}\0${decision.reportCarrierId}`)
      || !projection.fidelityCeiling.allowedDegradationIds.includes(decision.degradationId)
      || !projection.fidelityCeiling.reportCarriers.some((carrier) => carrier.clientDialectId === decision.clientDialectId
        && carrier.reportCarrierId === decision.reportCarrierId && carrier.contractVersion === 'degradation-report.v1')
    ))
    || singleWireOperation(group).fidelityAdmission.degradationDecisions.some((decision) =>
      !singleWireOperation(group).reviewedDegradationApprovals?.some((candidate) => sameJson(candidate, decision)))
    || !behaviorBindingsWithin(singleWireOperation(group).effectiveBehaviorBindings, projection.behaviorCeiling, domains)
  ) {
    throw new CompiledGroupError(`Group ${group.groupId} does not exactly match admitted deployment ${binding.deployment.deploymentId}`);
  }
}

function approvedGroup(
  configurationRevision: string,
  configurationContentDigest: string,
  tenantId: string,
  group: CompiledDeploymentGroup,
  projection: TrustedProjectionImplementation,
  members: readonly CompiledGroupMember[],
  behaviorContractDefinitions: readonly BehaviorContractDefinition[],
  parameterDomainDefinitions: readonly ParameterDomainDefinition[],
  definitions: Pick<ApprovedCompiledGroup, 'behaviorContracts' | 'parameterDomains'>,
): CompiledPublicGroup {
  const contracts = new Map(behaviorContractDefinitions.map((definition) => [definition.behaviorContractId, definition]));
  const domains = new Map(parameterDomainDefinitions.map((definition) => [definition.parameterDomainId, definition]));
  assertClassifiedChatControlBindings(singleWireOperation(group).effectiveBehaviorBindings, {
    getBehaviorContract: (id) => contracts.get(id), getParameterDomain: (id) => domains.get(id),
  }, 'ceiling/group-union', singleWireOperation(group).operationId);
  for (const control of CHAT_CONTROL_REQUIREMENTS) {
    const selected = singleWireOperation(group).effectiveBehaviorBindings.find((binding) => contracts.get(binding.behaviorContractId)?.capabilityId === control.capabilityId);
    const domain = selected === undefined ? undefined : domains.get(selected.parameterBindings[0]!.parameterDomainId)?.domain;
    if (domain?.kind === 'enum' && domain.values.length === 1 && domain.values[0] === 'EXACT'
      && singleWireOperation(group).reviewedDegradationApprovals?.some((decision) => decision.when.semanticFeatureId === control.semanticFeatureId)) {
      throw new CompiledGroupError(`Group ${group.groupId}: exact Chat control contradicts its retained loss approval`);
    }
  }
  let providerManagedFallback: ReturnType<typeof admitProviderManagedFallback>;
  try { providerManagedFallback = admitProviderManagedFallback(group, members.map((member) => member.binding.deployment), contracts, domains); }
  catch (error) { throw new CompiledGroupError('Group provider-managed fallback authority is invalid', { cause: error }); }
  const record: ApprovedCompiledGroup = Object.freeze({
    providerManagedFallback,
    configurationRevision,
    tenantId,
    group: deepFreeze(structuredClone(group)),
    projection: snapshotProjection(projection),
    members: Object.freeze([...members]),
    behaviorContracts: definitions.behaviorContracts,
    parameterDomains: definitions.parameterDomains,
  });
  const admitted = new CompiledPublicGroup(
    record.configurationRevision, configurationContentDigest, record.tenantId, record.group, record.members.map((member) => member.deploymentId),
  );
  APPROVED_GROUPS.set(admitted, record);
  return admitted;
}

function snapshotProjection(projection: TrustedProjectionImplementation): TrustedProjectionImplementation {
  return Object.freeze({
    implementationId: projection.implementationId,
    implementationVersion: projection.implementationVersion,
    assertProjection: captureMethod(projection, projection.assertProjection, 'trusted projection.assertProjection'),
    prepareCanonicalRequest: captureMethod(projection, projection.prepareCanonicalRequest, 'trusted projection.prepareCanonicalRequest'),
    admitFidelity: captureMethod(projection, projection.admitFidelity, 'trusted projection.admitFidelity'),
    createStreamProjection: captureMethod(projection, projection.createStreamProjection, 'trusted projection.createStreamProjection'),
  });
}

/** A request session is trusted code too: capture its method before the first event. */
function approvedStreamProjection(projection: TrustedStreamProjection): TrustedStreamProjection {
  const project = projection.project;
  if (typeof project !== 'function') throw new CompiledGroupError('trusted stream projection must provide project()');
  return Object.freeze({
    project: Object.freeze((event: ModelStreamEvent): readonly unknown[] => Reflect.apply(project, projection, [event])),
  });
}

export interface CompiledInputTokenCount {
  readonly inputTokens: number;
  /** True when the serving provider has no count of its own and this is a local estimate. */
  readonly estimated: boolean;
  /** The fidelity policy the counting Group admitted the request under. */
  readonly policy: FidelityPolicy;
}

/** A sealed Engine handle; a structurally forged instance cannot be executed. */
export class CompiledPublicGroup {
  readonly configurationRevision: string;
  readonly configurationContentDigest: string;
  readonly tenantId: string;
  readonly group: CompiledDeploymentGroup;
  /** Discovery-safe member identity only; bindings and routes remain private. */
  readonly deploymentIds: readonly string[];

  constructor(
    configurationRevision: string,
    configurationContentDigest: string,
    tenantId: string,
    group: CompiledDeploymentGroup,
    deploymentIds: readonly string[],
  ) {
    this.configurationRevision = configurationRevision;
    this.configurationContentDigest = configurationContentDigest;
    this.tenantId = tenantId;
    this.group = group;
    this.deploymentIds = Object.freeze([...deploymentIds]);
    Object.freeze(this);
  }
}

/** A sealed ModelGroup dialect handle; a structurally forged instance cannot be executed. */
export class CompiledPublicModelGroup {
  readonly configurationRevision: string;
  readonly configurationContentDigest: string;
  readonly tenantId: string;
  readonly modelGroupId: string;
  readonly publicModelId: string;
  readonly clientDialectId: string;
  readonly enabled: boolean;
  readonly listed: boolean;
  readonly modelGroupStrategyId: string;
  /** Candidate DeploymentGroups in authored member order. */
  readonly candidateGroupIds: readonly string[];

  constructor(fields: {
    readonly configurationRevision: string;
    readonly configurationContentDigest: string;
    readonly tenantId: string;
    readonly modelGroupId: string;
    readonly publicModelId: string;
    readonly clientDialectId: string;
    readonly enabled: boolean;
    readonly listed: boolean;
    readonly modelGroupStrategyId: string;
    readonly candidateGroupIds: readonly string[];
  }) {
    this.configurationRevision = fields.configurationRevision;
    this.configurationContentDigest = fields.configurationContentDigest;
    this.tenantId = fields.tenantId;
    this.modelGroupId = fields.modelGroupId;
    this.publicModelId = fields.publicModelId;
    this.clientDialectId = fields.clientDialectId;
    this.enabled = fields.enabled;
    this.listed = fields.listed;
    this.modelGroupStrategyId = fields.modelGroupStrategyId;
    this.candidateGroupIds = Object.freeze([...fields.candidateGroupIds]);
    Object.freeze(this);
  }
}

/** Every public address resolves to one of these. */
export type CompiledPublicTarget = CompiledPublicGroup | CompiledPublicModelGroup;

/** The admitted candidate Groups of a sealed ModelGroup dialect, in authored order. */
export function compiledModelGroupCandidates(handle: CompiledPublicModelGroup): readonly CompiledPublicGroup[] {
  return APPROVED_MODEL_GROUPS.get(handle)?.candidates ?? [];
}

export type CompiledGroupErrorKind = 'Configuration' | 'Request' | 'UnsupportedRequest' | 'NotFound';

/**
 * Closed discriminators for admission refusals a client dialect may name to
 * the caller. One carries no Group id and no Error text; every gateway variant words it
 * from `COMPILED_GROUP_PUBLIC_REASON_MESSAGES`.
 */
export const COMPILED_GROUP_PUBLIC_REASONS = Object.freeze([
  'provider-confined',
  'chat-tools-require-effort-none',
  'chat-tools-require-effort-none-or-best-effort',
  'forced-tool-choice-requires-effort-none',
  'forced-tool-choice-requires-effort-none-or-best-effort',
  'parallel-tool-calls-false-requires-best-effort',
  'reasoning-effort-unadmitted',
  'reasoning-effort-requires-best-effort',
  'reasoning-effort-value-unadmitted',
  'reasoning-control-unadmitted',
  'reasoning-summary-unadmitted',
  'reasoning-summary-value-unadmitted',
  'output-limit-required',
  'unadmitted-tool',
  'unadmitted-tool-control',
  'unadmitted-nested-tool',
  'unnestable-tool',
  'opaque-declaring-item',
  'web-search-unsupported',
  'cached-web-search-only',
  'tool-requires-best-effort',
  'hosted-tool-choice-auto-only',
  'replayed-tool-signature-requires-best-effort',
  'continuation-state-unavailable',
  'file-reference-incompatible-route',
  'file-reference-ambiguous-owner',
  'capability-unadmitted',
] as const);

export type CompiledGroupPublicReason = (typeof COMPILED_GROUP_PUBLIC_REASONS)[number];

/**
 * The declared tool a tool refusal names: its position in the public `tools`
 * array and its canonical type. The type comes from the closed canonical tool
 * union, never from caller text, so a gateway may render it verbatim.
 */
export interface CompiledGroupPublicTool {
  readonly index: number;
  readonly type: ToolDefinition['type'];
}

/**
 * A strict refusal of a degradation the Group reviews for best effort: a
 * request-phase FidelityError like any other, naming the path and the
 * degradation's code. It also carries the closed reason a gateway may name, so
 * the caller learns how to get the request served.
 */
export class CompiledFidelityRefusal extends FidelityError {
  readonly publicReason: CompiledGroupPublicReason;

  constructor(issues: ConstructorParameters<typeof FidelityError>[0], publicReason: CompiledGroupPublicReason) {
    super(issues, 'request');
    this.publicReason = publicReason;
  }
}

/** Portable refusal retaining the actual authority layer that blocked dispatch. */
export class CompiledProviderConfinementError extends CompiledFidelityRefusal {
  readonly source: string;

  constructor(source: string) {
    super([{ code: 'router.provider.confined', path: '$.model', feature: `provider limit: ${source}`, fidelity: 'unsupported' }], 'provider-confined');
    this.name = 'CompiledProviderConfinementError';
    this.source = source;
  }
}

/** Why a request's own provider pin left nothing that can serve it. */
export type CompiledProviderNotServedReason = 'not-serving' | 'not-ready' | 'continuation' | 'unservable';

/**
 * A request's own provider pin (`x-tokedex-provider`, or an SDK's `providers`
 * option) leaves no provider that can serve it. It names the providers that
 * could, for this caller, so the caller can pin one of them or drop the pin.
 * It is a provider limit like any other authority's, so every walk that moves
 * past a confined candidate moves past it too.
 */
export class CompiledProviderNotServedError extends CompiledProviderConfinementError {
  /** The pin the request carried. */
  readonly requested: readonly string[];
  /**
   * The providers this caller can dispatch to that admit the request, sorted:
   * each one has a ready key, is within the caller's provider limits and
   * serves the request as sent.
   */
  readonly providers: readonly string[];
  readonly reason: CompiledProviderNotServedReason;
  /**
   * When no provider qualifies, why the providers that do have keys here
   * refuse the request: the setting to change. Public messages add it.
   */
  readonly refusal: unknown;

  constructor(requested: readonly string[], providers: readonly string[], reason: CompiledProviderNotServedReason, refusal?: unknown) {
    super(REQUEST_PROVIDER_SOURCE);
    this.name = 'CompiledProviderNotServedError';
    this.requested = Object.freeze([...requested]);
    this.providers = Object.freeze([...new Set(providers)].sort());
    this.reason = reason;
    this.refusal = this.providers.length === 0 ? refusal : undefined;
    this.message = providerNotServedMessage(this.requested, this.providers, reason);
  }
}

function providerNotServedMessage(requested: readonly string[], providers: readonly string[], reason: CompiledProviderNotServedReason): string {
  const named = requested.join(', ');
  const plural = requested.length > 1;
  const alternatives = `Providers that can serve it here: ${providers.length === 0 ? 'none' : providers.join(', ')}.`;
  switch (reason) {
    case 'not-serving': return `${named} ${plural ? 'do' : 'does'} not serve this model on this API. ${alternatives}`;
    case 'not-ready': return `${named} ${plural ? 'are' : 'is'} not configured here: no ready provider key. ${alternatives}`;
    case 'continuation': return `This conversation continues on ${providers.join(', ')}, which the request's provider pin (${named}) leaves out.`;
    case 'unservable': return `None of the requested providers (${named}) can serve this request. ${alternatives}`;
  }
}

// Embedded callers receive the error directly. Keep their remedy identical
// to the one the gateway sends, including the narrower cached-only contract.
const SEARCH_GUIDANCE = 'Choose a compatible model or turn off web search in your client if it supports that option.';
export const WEB_SEARCH_UNSUPPORTED = `This route cannot preserve the requested web search. ${SEARCH_GUIDANCE}`;
export function unsupportedSearchMessage(control?: string): string {
  if (control === 'signed-history') return SIGNED_SEARCH_RECOVERY;
  return control === 'max_uses'
    ? 'This route cannot enforce the web search limit (max_uses). Choose a model that supports limited web search through Anthropic Messages.'
    : WEB_SEARCH_UNSUPPORTED;
}
export function cachedSearchOnlyMessage(path = 'this request'): string {
  return `${path} requires a different search mode. This model supports only web_search with external_web_access set to false and tool_choice omitted or "auto". ${SEARCH_GUIDANCE}`;
}

export class CompiledGroupError extends Error {
  readonly kind: CompiledGroupErrorKind;
  readonly publicReason: CompiledGroupPublicReason | undefined;
  readonly publicTool: CompiledGroupPublicTool | undefined;
  /**
   * The values the Group's reviewed domain admits, for a reason about a
   * value outside it, or code-owned paths and closed tool types. These are
   * never free-form caller text.
   */
  readonly publicValues: readonly string[] | undefined;
  /** The request omitted the field the reason names, which changes only the reason's wording. */
  readonly publicFieldOmitted: boolean;

  constructor(
    message: string,
    options?: ErrorOptions & {
      readonly kind?: CompiledGroupErrorKind;
      readonly publicReason?: CompiledGroupPublicReason;
      readonly publicTool?: CompiledGroupPublicTool;
      readonly publicValues?: readonly string[];
      readonly publicFieldOmitted?: boolean;
    },
  ) {
    super(options?.publicReason === 'web-search-unsupported' ? unsupportedSearchMessage(options.publicValues?.[0])
      : options?.publicReason === 'cached-web-search-only' ? cachedSearchOnlyMessage(options.publicValues?.[0])
      : `compiled public group: ${message}`, options);
    this.name = 'CompiledGroupError';
    this.kind = options?.kind ?? 'Configuration';
    this.publicReason = options?.publicReason;
    this.publicTool = options?.publicTool;
    this.publicValues = options?.publicValues;
    this.publicFieldOmitted = options?.publicFieldOmitted ?? false;
  }
}

/**
 * The addressed model has nothing this call can dispatch to: it is turned
 * off, or none of its providers has a credential and a valid endpoint. A
 * ModelGroup walk skips it like any unavailable candidate; a caller hears
 * that the model is unavailable, not that a path is missing.
 */
export class CompiledModelUnavailableError extends CompiledGroupError {
  constructor(message: string) {
    super(message, { kind: 'NotFound' });
  }
}

function requestError(message: string): CompiledGroupError {
  return new CompiledGroupError(message, { kind: 'Request' });
}

// A reasoning control the Group has no carrier for is named by its canonical
// path, so the caller knows which one to stop sending.
function unadmittedReasoningControl(message: string, parameterId: string): CompiledGroupError {
  if (parameterId === 'reasoning.effort') return unsupportedRequestError(message, 'reasoning-effort-unadmitted');
  const path = CANONICAL_PARAMETER_PATHS[parameterId];
  if (path === undefined) return unsupportedRequestError(message);
  return new CompiledGroupError(message, {
    kind: 'UnsupportedRequest',
    publicReason: 'reasoning-control-unadmitted',
    publicValues: [path],
  });
}

function unsupportedRequestError(message: string, publicReason?: CompiledGroupPublicReason): CompiledGroupError {
  return new CompiledGroupError(message, {
    kind: 'UnsupportedRequest',
    ...(publicReason === undefined ? {} : { publicReason }),
  });
}

function unsupportedToolControl(message: string, path: string, type: string): CompiledGroupError {
  const search = type === 'googleSearch' || type === 'web_search_call' || type === 'web_search' || type === 'web_search_preview';
  return new CompiledGroupError(message, {
    kind: 'UnsupportedRequest', publicReason: search ? 'web-search-unsupported' : 'unadmitted-tool-control', publicValues: [path, type],
  });
}

// Tool projection flattens namespaces and translates hosted search, so a
// refusal raised on the projected request counts positions in a list the
// caller never sent. Every tool it can name passed through projection
// unchanged, so its position in the caller's own list is found by identity;
// one that cannot be found keeps its reason but not a position.
function callerToolPosition(error: unknown, caller: CanonicalResponseRequest, projected: CanonicalResponseRequest): unknown {
  if (!(error instanceof CompiledGroupError) || error.publicTool === undefined || caller.tools === projected.tools) return error;
  const tool = projected.tools?.[error.publicTool.index];
  const index = tool === undefined ? -1 : caller.tools?.indexOf(tool) ?? -1;
  return new CompiledGroupError(error.message.replace(/^compiled public group: /u, ''), {
    kind: error.kind,
    ...(error.publicReason === undefined ? {} : { publicReason: error.publicReason }),
    ...(index >= 0 ? { publicTool: { index, type: error.publicTool.type } } : {}),
    cause: error.cause,
  });
}

// A refusal of one declared tool names that tool, so a client that sends a
// list of tools (Codex, Copilot) can tell which one the model cannot take.
function unsupportedToolError(
  message: string,
  publicReason: 'unadmitted-tool' | 'unadmitted-nested-tool' | 'web-search-unsupported' | 'tool-requires-best-effort' | 'hosted-tool-choice-auto-only',
  index: number,
  tool: ToolDefinition,
): CompiledGroupError {
  return new CompiledGroupError(message, {
    kind: 'UnsupportedRequest', publicTool: { index, type: tool.type },
    publicReason: declaredToolFamily(tool.type)?.capabilityId === 'tools.web-search' ? 'web-search-unsupported' : publicReason,
  });
}

// A top-level tool is named by its index; one replayed in an input item, by its path.
function unsupportedDeclarationError(
  message: string,
  publicReason: 'unadmitted-tool' | 'unadmitted-nested-tool',
  declaration: ToolDeclaration,
): CompiledGroupError {
  return declaration.index === undefined
    ? unsupportedToolControl(message, declaration.path, declaration.tool.type)
    : unsupportedToolError(message, publicReason, declaration.index, declaration.tool);
}

export interface CompileCompiledGroupsOptions {
  readonly adapters: TrustedAdapterRegistry;
  readonly projections: TrustedProjectionRegistry;
  readonly routingStrategies: TrustedRoutingStrategyRegistry;
  readonly behaviors: TrustedBehaviorRegistry;
  readonly validator: CompiledConfigurationValidator;
  /** Required when the admitted configuration authors ModelGroups. */
  readonly modelGroupStrategies?: TrustedModelGroupStrategyRegistry;
  /** Facts for cost and quality ModelGroups; a gap makes only those ModelGroups unavailable. */
  readonly modelMetadata?: TrustedModelMetadata;
  /** An explicitly admitted immutable plan; changed inputs or registrations take the full admission path. */
  readonly admittedPlan?: AdmittedCompiledGroupPlan;
}

declare const ADMITTED_PLAN_BRAND: unique symbol;

/** Opaque admission capability. Its factory performs every ordinary compiled trust check. */
export interface AdmittedCompiledGroupPlan {
  readonly [ADMITTED_PLAN_BRAND]: true;
  readonly input: CompiledProviderConfiguration;
  readonly modelGroups: readonly CompiledModelGroup[];
  readonly detachedRouterReview?: object;
  readonly installedRouters: readonly { readonly modelGroupId: string; readonly publicModelId: string; readonly clientDialectIds: readonly string[]; readonly unavailableReason?: string }[];
  createComposition(): CompileCompiledGroupsOptions;
}

interface AdmittedPlanRecord {
  readonly compilation: CompiledGroupCompilation;
  readonly hasModelGroupStrategies: boolean;
  readonly hasModelMetadata: boolean;
}

const ADMITTED_PLANS = new WeakMap<AdmittedCompiledGroupPlan, AdmittedPlanRecord>();
const ADMITTED_REGISTRATIONS = new WeakMap<object, {
  readonly plan: AdmittedCompiledGroupPlan;
  readonly entries: readonly (readonly [string, unknown])[];
}>();
const REGISTRATION_KEYS = ['adapters', 'projections', 'routingStrategies', 'behaviors', 'validator', 'modelGroupStrategies', 'modelMetadata'] as const;

function matchingAdmittedPlan(input: unknown, options: CompileCompiledGroupsOptions): AdmittedCompiledGroupPlan | undefined {
  const plan = options.admittedPlan;
  if (plan === undefined) return undefined;
  const record = ADMITTED_PLANS.get(plan);
  if (record === undefined || input !== plan.input) return undefined;
  for (const key of REGISTRATION_KEYS) {
    const registration = options[key];
    if (registration === undefined) {
      if (key === 'modelGroupStrategies' && !record.hasModelGroupStrategies || key === 'modelMetadata' && !record.hasModelMetadata) continue;
      return undefined;
    }
    const admitted = ADMITTED_REGISTRATIONS.get(registration);
    if (admitted?.plan !== plan) return undefined;
    const fields = Object.getOwnPropertyDescriptors(registration);
    if (Reflect.ownKeys(fields).length !== admitted.entries.length || admitted.entries.some(([name, value]) => {
      const field = fields[name];
      return field === undefined || !('value' in field) || field.value !== value;
    })) return undefined;
  }
  return plan;
}

/**
 * Admit fixed authority once, then create independent runtimes with fresh ports.
 * Registries must be immutable: selected executable callbacks retain their
 * original receivers. Per-request and per-runtime state belongs in ports.
 */
let groupAdmissions = 0;

/** How many times `admitCompiledGroups` admitted a document's Groups in this process; tests read the difference. */
export function compiledGroupAdmissions(): number {
  return groupAdmissions;
}

export function admitCompiledGroups(input: unknown, options: CompileCompiledGroupsOptions): AdmittedCompiledGroupPlan {
  groupAdmissions += 1;
  for (const key of REGISTRATION_KEYS) {
    const registration = options[key];
    if (registration !== undefined && !Object.isFrozen(registration)) {
      throw new CompiledGroupError(`reusable compiled admission requires an immutable ${key} registry`);
    }
  }
  const snapshot = snapshotCompileOptions(options);
  const owned = deepFreeze(structuredClone(snapshot.validator.validate(input, snapshot.behaviors)));
  const compilation = compileGroups(owned, { ...snapshot, validator: {
    validate(candidate, authority) {
      return candidate === owned && authority === snapshot.behaviors ? owned : snapshot.validator.validate(candidate, authority);
    },
  } });
  return registeredPlan(owned, snapshot, compilation);
}

function registeredPlan(owned: CompiledProviderConfiguration, snapshot: CompileCompiledGroupsOptions, compilation: CompiledGroupCompilation, detachedRouterReview?: object): AdmittedCompiledGroupPlan {
  const copy = <Registry extends object>(registry: Registry, plan: AdmittedCompiledGroupPlan): Registry => {
    const wrapper = { ...registry };
    ADMITTED_REGISTRATIONS.set(wrapper, { plan, entries: Object.entries(wrapper) });
    return wrapper;
  };
  const plan = Object.freeze({
    input: owned,
    ...(detachedRouterReview === undefined ? {} : { detachedRouterReview }),
    installedRouters: compilation.installedRouters ?? Object.freeze([]),
    modelGroups: Object.freeze([...new Map(compilation.modelGroups.map((handle) => {
      const row = APPROVED_MODEL_GROUPS.get(handle)!.modelGroup;
      return [row.modelGroupId, row];
    })).values()]),
    createComposition: (): CompileCompiledGroupsOptions => ({
      adapters: copy(snapshot.adapters, plan),
      projections: copy(snapshot.projections, plan),
      routingStrategies: copy(snapshot.routingStrategies, plan),
      behaviors: copy(snapshot.behaviors, plan),
      validator: copy(snapshot.validator, plan),
      ...(snapshot.modelGroupStrategies === undefined ? {} : { modelGroupStrategies: copy(snapshot.modelGroupStrategies, plan) }),
      ...(snapshot.modelMetadata === undefined ? {} : { modelMetadata: copy(snapshot.modelMetadata, plan) }),
      admittedPlan: plan,
    }),
  }) as AdmittedCompiledGroupPlan;
  ADMITTED_PLANS.set(plan, { compilation, hasModelGroupStrategies: snapshot.modelGroupStrategies !== undefined, hasModelMetadata: snapshot.modelMetadata !== undefined });
  return plan;
}

function captureMethod<Args extends unknown[], Result>(
  receiver: object,
  method: ((...args: Args) => Result) | undefined,
  name: string,
): (...args: Args) => Result {
  if (typeof method !== 'function') throw new CompiledGroupError(`${name} must be a callable trusted composition method`);
  return Object.freeze((...args: Args) => Reflect.apply(method, receiver, args));
}

/**
 * Keep the installed composition's callable authority fixed across replacement
 * while retaining its receiver and any state it deliberately owns.
 */
function snapshotCompileOptions(options: CompileCompiledGroupsOptions): CompileCompiledGroupsOptions {
  const adapters = options.adapters;
  const projections = options.projections;
  const routingStrategies = options.routingStrategies;
  const behaviors = options.behaviors;
  const validator = options.validator;
  const modelGroupStrategies = options.modelGroupStrategies;
  const modelMetadata = options.modelMetadata;
  return Object.freeze({
    adapters: Object.freeze({
      adapterRegistryContentDigest: adapters.adapterRegistryContentDigest,
      get: captureMethod(adapters, adapters.get, 'trusted adapter registry.get'),
    }),
    projections: Object.freeze({
      projectionRegistryContentDigest: projections.projectionRegistryContentDigest,
      get: captureMethod(projections, projections.get, 'trusted projection registry.get'),
    }),
    routingStrategies: Object.freeze({
      routingStrategyRegistryContentDigest: routingStrategies.routingStrategyRegistryContentDigest,
      get: captureMethod(routingStrategies, routingStrategies.get, 'trusted routing-strategy registry.get'),
    }),
    behaviors: isImmutableUpstreamCapabilityAuthority(behaviors) ? behaviors : Object.freeze({
      ...(behaviors.operatorProfiles === undefined ? {} : { operatorProfiles: deepFreeze(structuredClone(behaviors.operatorProfiles)) }),
      behaviorRegistryContentDigest: behaviors.behaviorRegistryContentDigest,
      getBehaviorContract: captureMethod(behaviors, behaviors.getBehaviorContract, 'trusted behavior registry.getBehaviorContract'),
      getParameterDomain: captureMethod(behaviors, behaviors.getParameterDomain, 'trusted behavior registry.getParameterDomain'),
      getUpstreamCapability: captureMethod(behaviors, behaviors.getUpstreamCapability, 'trusted behavior registry.getUpstreamCapability'),
      getAdapterManifest: captureMethod(behaviors, behaviors.getAdapterManifest, 'trusted behavior registry.getAdapterManifest'),
    }),
    validator: Object.freeze({
      validate: captureMethod(validator, validator.validate, 'compiled configuration validator.validate'),
    }),
    ...(modelGroupStrategies === undefined ? {} : { modelGroupStrategies: Object.freeze({
      modelGroupStrategyRegistryContentDigest: modelGroupStrategies.modelGroupStrategyRegistryContentDigest,
      strategies: deepFreeze(structuredClone(modelGroupStrategies.strategies)),
      get: captureMethod(modelGroupStrategies, modelGroupStrategies.get, 'trusted ModelGroup strategy registry.get'),
    }) }),
    ...(modelMetadata === undefined ? {} : { modelMetadata: Object.freeze({
      modelMetadataContentDigest: modelMetadata.modelMetadataContentDigest,
      publishedMetrics: Object.freeze([...modelMetadata.publishedMetrics]),
      price: captureMethod(modelMetadata, modelMetadata.price, 'trusted model metadata.price'),
      intelligence: captureMethod(modelMetadata, modelMetadata.intelligence, 'trusted model metadata.intelligence'),
      costPerTask: captureMethod(modelMetadata, modelMetadata.costPerTask, 'trusted model metadata.costPerTask'),
      timePerTask: captureMethod(modelMetadata, modelMetadata.timePerTask, 'trusted model metadata.timePerTask'),
      variants: captureMethod(modelMetadata, modelMetadata.variants, 'trusted model metadata.variants'),
    }) }),
  });
}

function snapshotPorts(ports: CompiledEnginePorts): CompiledEnginePorts {
  const authentication = ports.authentication;
  const slotResolver = ports.slotResolver === undefined ? undefined : Object.freeze({
    resolve: captureMethod(ports.slotResolver, ports.slotResolver.resolve, 'compiled slot resolver.resolve'),
  });
  const credentialReady = captureMethod(authentication, authentication.isReady, 'compiled authentication.isReady');
  const continuationStore = ports.continuationStore;
  const secrets = ports.secrets;
  if (
    ports.continuationStorageTtlMs !== undefined
    && (!Number.isSafeInteger(ports.continuationStorageTtlMs) || ports.continuationStorageTtlMs <= 0)
  ) {
    throw new CompiledGroupError('compiled continuation storage TTL must be a positive safe integer');
  }
  const documentLimits = snapshotDocumentLimits(ports.documentLimits);
  return Object.freeze({
    authentication: Object.freeze({
      resolve: captureMethod(authentication, authentication.resolve, 'compiled authentication.resolve'),
      isReady: (identity: Parameters<CompiledAuthenticationResolver['isReady']>[0]) => {
        try { resolveCompiledEndpoint(identity, slotResolver); } catch { return false; }
        return credentialReady(identity);
      },
      ...(authentication.candidates === undefined ? {} : {
        candidates: captureMethod(authentication, authentication.candidates, 'compiled authentication.candidates'),
      }),
      ...(authentication.credentialAffinity === undefined ? {} : {
        credentialAffinity: captureMethod(authentication, authentication.credentialAffinity, 'compiled authentication.credentialAffinity'),
      }),
    }),
    ...(slotResolver === undefined ? {} : { slotResolver }),
    continuationStore: Object.freeze({
      put: captureMethod(continuationStore, continuationStore.put, 'compiled continuation store.put'),
      resolve: captureMethod(continuationStore, continuationStore.resolve, 'compiled continuation store.resolve'),
      consume: captureMethod(continuationStore, continuationStore.consume, 'compiled continuation store.consume'),
    }),
    ...(ports.continuationStorageTtlMs === undefined ? {} : { continuationStorageTtlMs: ports.continuationStorageTtlMs }),
    ...(ports.leaseTtlMs === undefined ? {} : { leaseTtlMs: ports.leaseTtlMs }),
    ...(ports.now === undefined ? {} : { now: ports.now }),
    ...(ports.sleep === undefined ? {} : { sleep: ports.sleep }),
    ...(ports.randomUuid === undefined ? {} : { randomUuid: ports.randomUuid }),
    ...(secrets === undefined ? {} : { secrets: Object.freeze({
      resolve: captureMethod(secrets, secrets.resolve, 'compiled sensitive value resolver.resolve'),
    }) }),
    ...(ports.observer === undefined ? {} : { observer: ports.observer }),
    ...(ports.health === undefined ? {} : { health: ports.health }),
    ...(ports.fetchImpl === undefined ? {} : { fetchImpl: ports.fetchImpl }),
    ...(ports.nativeBatch === undefined ? {} : { nativeBatch: Object.freeze({ ...ports.nativeBatch }) }),
    ...(ports.keepRaw === undefined ? {} : { keepRaw: ports.keepRaw }),
    ...(ports.documentFetch === undefined ? {} : { documentFetch: ports.documentFetch }),
    ...(documentLimits === undefined ? {} : { documentLimits }),
  });
}

function snapshotDocumentLimits(limits: CompiledDocumentLimits | undefined): CompiledDocumentLimits | undefined {
  if (limits === undefined) return undefined;
  const { maxDocuments, maxTotalDocumentBytes } = limits;
  for (const [name, value] of [['maxDocuments', maxDocuments], ['maxTotalDocumentBytes', maxTotalDocumentBytes]] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) throw new CompiledGroupError(`compiled document limit ${name} must be a positive safe integer`);
  }
  return Object.freeze({
    ...(maxDocuments === undefined ? {} : { maxDocuments }),
    ...(maxTotalDocumentBytes === undefined ? {} : { maxTotalDocumentBytes }),
  });
}

interface CompiledGroupCompilation {
  readonly input: CompiledProviderConfiguration;
  readonly identity: CompiledConfigurationIdentity;
  readonly groups: readonly CompiledPublicGroup[];
  readonly modelGroups: readonly CompiledPublicModelGroup[];
  readonly unavailableRouters?: ReadonlyMap<string, string>;
  readonly installedRouters?: AdmittedCompiledGroupPlan['installedRouters'];
  readonly byAddress: ReadonlyMap<string, CompiledPublicTarget>;
  readonly byId: ReadonlyMap<string, CompiledPublicGroup>;
}

/** Build output, not a caller configuration. Only the release build may establish its provenance. */
export interface PrecomputedCompiledGroups {
  readonly schemaVersion: 'engine-group-index.v1';
  readonly bindings: readonly PrecomputedBinding[];
  readonly groups: readonly {
    readonly groupId: string;
    readonly deploymentIds: readonly string[];
    readonly providerManagedFallback: ApprovedCompiledGroup['providerManagedFallback'];
  }[];
  readonly modelGroups: readonly {
    readonly handle: CompiledPublicModelGroup;
    readonly modelGroupId: string;
    readonly providerConfined: boolean;
    readonly clientDialectId: string;
    readonly candidateGroupIds: readonly string[];
    readonly tree: StrategyTree;
    readonly selection: StrategyTreeEvaluation<StrategyTreeMember>;
    readonly efforts?: EffortRankings<StrategyTreeMember>;
    readonly strategyErrors?: readonly StrategyTreeError[];
  }[];
  readonly byAddress: readonly (readonly [string, 'group' | 'modelGroup', number])[];
  readonly byId: readonly (readonly [string, number])[];
}

/** Run ordinary engine admission offline and retain the actual reusable private index. */
export function precomputeCompiledGroups(input: unknown, options: CompileCompiledGroupsOptions): PrecomputedCompiledGroups {
  const compilation = compileGroups(input, options);
  const { groups, modelGroups } = compilation;
  const bindings = new Map<string, CompiledAdapterBinding>();
  for (const group of groups) for (const member of APPROVED_GROUPS.get(group)!.members) bindings.set(member.deploymentId, member.binding);
  return {
    schemaVersion: 'engine-group-index.v1',
    bindings: [...bindings.values()].map(precomputedBinding),
    groups: groups.map((group) => ({
      groupId: group.group.groupId,
      deploymentIds: group.deploymentIds,
      providerManagedFallback: APPROVED_GROUPS.get(group)!.providerManagedFallback,
    })),
    modelGroups: modelGroups.map((handle) => {
      const { modelGroup, dialect, candidates, ...record } = APPROVED_MODEL_GROUPS.get(handle)!;
      return { handle, modelGroupId: modelGroup.modelGroupId, clientDialectId: dialect.clientDialectId,
        candidateGroupIds: candidates.map((group) => group.group.groupId), ...record };
    }),
    byAddress: [...compilation.byAddress].map(([key, target]) => target instanceof CompiledPublicGroup
      ? [key, 'group', groups.indexOf(target)] : [key, 'modelGroup', modelGroups.indexOf(target)]),
    byId: [...compilation.byId].map(([key, group]) => [key, groups.indexOf(group)]),
  };
}

/**
 * Restore build-proven data, never user input: the caller has established that
 * `index` is what the build admitted from exactly `input`. No validation, Group
 * compilation, strategy evaluation, or public address derivation runs here.
 * Executable callbacks still come exclusively from installed code registries.
 */
export function restoreBuildValidatedCompiledGroups(
  input: CompiledProviderConfiguration,
  index: PrecomputedCompiledGroups,
  options: CompileCompiledGroupsOptions,
): AdmittedCompiledGroupPlan {
  if (index.schemaVersion !== 'engine-group-index.v1') throw new CompiledGroupError('unsupported precomputed Group index');
  const owned = deepFreeze(input);
  deepFreeze(index);
  const snapshot = snapshotCompileOptions(options);
  const behaviorContracts = new Map(owned.behaviorContractDefinitions.map((definition) => [definition.behaviorContractId, definition]));
  const parameterDomains = new Map(owned.parameterDomainDefinitions.map((definition) => [definition.parameterDomainId, definition]));
  const deployments = new Map(owned.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const implementations = new Map<TrustedAdapterImplementation, TrustedAdapterImplementation>();
  const bindings = new Map(index.bindings.map((entry) => [entry.deploymentId,
    restoreBuildValidatedBinding(owned.tenantId, deployments.get(entry.deploymentId)!, entry, snapshot.adapters, parameterDomains, implementations)]));
  const authored = new Map(owned.deploymentGroups.map((group) => [group.groupId, group]));
  const groups = index.groups.map((entry) => {
    const group = authored.get(entry.groupId)!;
    const projection = snapshot.projections.get(group.projectionContract.trustedImplementationId, group.projectionContract.trustedImplementationVersion);
    if (projection === undefined) throw new CompiledGroupError('precomputed Group has no installed projection');
    const handle = new CompiledPublicGroup(owned.revision, owned.contentDigest, owned.tenantId, group, entry.deploymentIds);
    APPROVED_GROUPS.set(handle, Object.freeze({ configurationRevision: owned.revision, tenantId: owned.tenantId,
      group, projection: snapshotProjection(projection), members: Object.freeze(entry.deploymentIds.map((deploymentId) => Object.freeze({ deploymentId, binding: bindings.get(deploymentId)! }))),
      providerManagedFallback: entry.providerManagedFallback, behaviorContracts, parameterDomains }));
    return handle;
  });
  const byId = new Map(index.byId.map(([key, offset]) => [key, groups[offset]!]));
  const modelGroups = index.modelGroups.map((entry) => {
    const handle = new CompiledPublicModelGroup(entry.handle);
    const modelGroup = owned.modelGroups!.find((group) => group.modelGroupId === entry.modelGroupId)!;
    APPROVED_MODEL_GROUPS.set(handle, Object.freeze({ modelGroup, providerConfined: entry.providerConfined,
      dialect: modelGroup.clientDialects.find((dialect) => dialect.clientDialectId === entry.clientDialectId)!,
      candidates: Object.freeze(entry.candidateGroupIds.map((id) => byId.get(id)!)), tree: entry.tree, selection: entry.selection,
      ...(entry.efforts === undefined ? {} : { efforts: entry.efforts }),
      ...(entry.strategyErrors === undefined ? {} : { strategyErrors: entry.strategyErrors }) }));
    return handle;
  });
  return registeredPlan(owned, snapshot, Object.freeze({
    input: owned,
    identity: Object.freeze({ tenantId: owned.tenantId, configurationRevision: owned.revision, configurationContentDigest: owned.contentDigest }),
    groups: Object.freeze(groups), modelGroups: Object.freeze(modelGroups), byId,
    byAddress: new Map(index.byAddress.map(([key, kind, offset]) => [key, kind === 'group' ? groups[offset]! : modelGroups[offset]!])),
  }));
}

/** The catalogue holds no facts for another authority's members or endpoints. */
function withoutForeignFacts(metadata: TrustedModelMetadata | undefined, modelIds: ReadonlySet<string>, endpointIds: ReadonlySet<string>): TrustedModelMetadata | undefined {
  if (metadata === undefined) return undefined;
  return {
    modelMetadataContentDigest: metadata.modelMetadataContentDigest,
    publishedMetrics: metadata.publishedMetrics,
    price: (endpointId) => endpointIds.has(endpointId) ? undefined : metadata.price(endpointId),
    intelligence: (modelId, variantId) => modelIds.has(modelId) ? undefined : metadata.intelligence(modelId, variantId),
    costPerTask: (modelId, variantId) => modelIds.has(modelId) ? undefined : metadata.costPerTask(modelId, variantId),
    timePerTask: (modelId, variantId) => modelIds.has(modelId) ? undefined : metadata.timePerTask(modelId, variantId),
    variants: (modelId) => modelIds.has(modelId) ? undefined : metadata.variants(modelId),
  };
}

/**
 * The public contract a router's candidates on one dialect share. Another
 * authority's Group seals its behavior and fidelity ceilings against its own
 * registries and admits each request under them, so only these must agree.
 */
function publicProjectionContract(group: CompiledPublicGroup) {
  const { behaviorCeiling: _behaviors, fidelityCeiling: _fidelity, ...contract } = group.group.projectionContract;
  return contract;
}

function reviewedStrategyTreeForLoad(input: unknown, label: string): StrategyTree {
  const parsed = parseStrategyTreeValue(input, {});
  if (!parsed.success) throw new CompiledGroupError(`${label} has an invalid reviewed strategy tree`);
  return deepFreeze(parsed.value);
}

function approvedModelGroups(
  compiled: CompiledProviderConfiguration,
  groups: readonly CompiledPublicGroup[],
  options: CompileCompiledGroupsOptions,
): readonly CompiledPublicModelGroup[] {
  if (compiled.modelGroups === undefined) return [];
  const registry = options.modelGroupStrategies;
  if (registry === undefined || compiled.revisionInputs.modelGroupStrategyRegistryDigest !== registry.modelGroupStrategyRegistryContentDigest) {
    throw new CompiledGroupError('compiled ModelGroup strategy registry digest does not match installed trusted ModelGroup strategies');
  }
  return approveModelGroupRows(compiled.modelGroups, compiled, new Map(groups.map((group) => [group.group.groupId, group])), registry, options.modelMetadata);
}

function approveModelGroupRows(
  rows: readonly CompiledModelGroup[],
  compiled: CompiledProviderConfiguration,
  groupsById: ReadonlyMap<string, CompiledPublicGroup>,
  registry: TrustedModelGroupStrategyRegistry,
  metadata: TrustedModelMetadata | undefined,
  detachedAuthorityDigest?: string,
  foreign?: ReadonlySet<CompiledPublicGroup>,
  authorityDigest?: string,
): readonly CompiledPublicModelGroup[] {
  const deploymentsById = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const handles: CompiledPublicModelGroup[] = [];
  for (const source of rows) {
    const modelGroup = deepFreeze(structuredClone(source));
    const label = `ModelGroup ${modelGroup.modelGroupId}`;
    const sealed = modelGroup.modelGroupStrategy;
    const strategy = sealed;
    let tree: StrategyTree;
    let strategyErrors: readonly StrategyTreeError[] | undefined;
    if (modelGroup.strategySource === 'reviewed') {
      const reviewed = registry.get(sealed.modelGroupStrategyId, sealed.modelGroupStrategyVersion);
      if (reviewed === undefined || canonicalJson(reviewedModelGroupStrategyIdentity(reviewed) as unknown as JsonValue) !== canonicalJson(sealed as unknown as JsonValue)) throw new CompiledGroupError(`${label} does not match its trusted ModelGroup strategy`);
      tree = reviewedStrategyTreeForLoad(compiledStrategyTree(sealed), label);
    } else if (modelGroup.strategySource === 'operator') {
      if (sealed.modelGroupStrategyId.startsWith('model-group.') || registry.strategies.some((entry) => entry.id === sealed.modelGroupStrategyId)) throw new CompiledGroupError(`${label} operator strategy id uses the reviewed namespace`);
      const syntax = parseStrategyTreeValue(compiledStrategyTree(sealed), {});
      if (!syntax.success) throw new CompiledGroupError(`${label} has an invalid operator strategy`, { cause: syntax.errors });
      let identity: CompiledModelGroupStrategy;
      // The Node write paths compute this digest; the artifact seal binds its provenance, without rehashing here.
      try { identity = operatorStrategyIdentity(sealed.modelGroupStrategyId, syntax.value, sealed.strategyDigest); }
      catch (cause) { throw new CompiledGroupError(`${label} has an inconsistent operator strategy`, { cause }); }
      const closure = compiled.modelGroupStrategies?.filter((entry) => entry.modelGroupStrategyId === sealed.modelGroupStrategyId && entry.modelGroupStrategyVersion === sealed.modelGroupStrategyVersion);
      if (canonicalJson(sealed as unknown as JsonValue) !== canonicalJson(identity as unknown as JsonValue)
        || closure?.length !== 1 || canonicalJson(closure[0] as unknown as JsonValue) !== canonicalJson(sealed as unknown as JsonValue)) throw new CompiledGroupError(`${label} has an inconsistent operator strategy`);
      tree = deepFreeze(syntax.value);

    } else throw new CompiledGroupError(`${label} has an invalid strategy source`);
    const parsed = parseStrategyTreeValue(tree, { publishedMetrics: metadata?.publishedMetrics ?? [] });
    if (!parsed.success) strategyErrors = deepFreeze([...parsed.errors]);
    if (
      modelGroup.maxRequestNativeAttempts > strategy.maximumNativeAttempts
      || modelGroup.fallbackEligibleFailureClasses.some((failure) => !strategy.fallbackEligibleFailureClasses.includes(failure))
    ) {
      throw new CompiledGroupError(`${label} has routing outside its trusted ModelGroup strategy`);
    }
    // Another authority's endpoints are keyed under its tenant, where no catalogue fact answers for them.
    const foreignEndpoint = (group: CompiledPublicGroup, deployment: CompiledDeployment) => `${group.tenantId}\0${deployment.endpointId}`;
    const facts = foreign === undefined ? metadata : withoutForeignFacts(metadata,
      new Set([...foreign].map((group) => group.group.canonicalModelId)),
      new Set([...foreign].flatMap((group) => APPROVED_GROUPS.get(group)!.members.map((member) => foreignEndpoint(group, member.binding.deployment)))));
    const sources = strategyTreeFactSources(facts);
    const endpointIds = (member: CompiledModelGroup['models'][number]) => {
      const layers = modelGroupProviderLayers(modelGroup, member);
      return member.deploymentGroups.flatMap((entry) => {
        const group = groupsById.get(entry.groupId);
        if (group === undefined || !foreign?.has(group)) {
          return (group?.deploymentIds ?? []).flatMap((id) => deploymentsById.get(id) ?? [])
            .filter((deployment) => providerAllowed(layers, deployment.providerId)).map((deployment) => deployment.endpointId);
        }
        return APPROVED_GROUPS.get(group)!.members.map((entry) => entry.binding.deployment)
          .filter((deployment) => providerAllowed(layers, deployment.providerId)).map((deployment) => foreignEndpoint(group, deployment));
      });
    };
    // Authored endpoint inventories determine facts; trusted request layers only narrow dispatch.
    const members = modelGroup.models.filter((member) => endpointIds(member).length > 0);
    const strategyFacts = { source: modelGroup.strategySource, id: strategy.modelGroupStrategyId, digest: strategy.strategyDigest };
    const pinnedSelection = deepFreeze(evaluateModelGroupSelection(tree, modelGroup.models, endpointIds, facts, strategyFacts));

    for (const dialect of modelGroup.clientDialects) {
      const candidates = dialect.candidates.map((candidate) => {
        const group = groupsById.get(candidate.groupId);
        if (group === undefined || group.group.canonicalModelId !== candidate.modelId || group.group.clientDialectId !== dialect.clientDialectId) {
          throw new CompiledGroupError(`${label} references an unadmitted candidate Group ${candidate.groupId}`);
        }
        return group;
      });
      const capacity = candidates.reduce((sum, candidate) => sum + candidate.group.totalNativeAttemptCeiling, 0);
      const first = candidates.find((candidate) => !foreign?.has(candidate)) ?? candidates[0]!;
      if (
        (modelGroup.candidateCoverage !== 'per-dialect' && modelGroup.maxRequestNativeAttempts > capacity)
        || candidates.some((candidate) => foreign?.has(candidate)
          ? !sameJson(publicProjectionContract(candidate), publicProjectionContract(first))
          : projectionContractJson(candidate.group) !== projectionContractJson(first.group))
      ) {
        throw new CompiledGroupError(`${label} dialect ${dialect.clientDialectId} does not match its candidate Groups`);
      }
      // Accepted efforts are the candidate Group's, so each dialect ranks on its
      // own. Only a group whose strategy source is reviewed ranks by effort. That
      // includes a group an admin created that references a reviewed strategy,
      // which the admin preview still evaluates at pinned variants. A group with
      // an operator-authored strategy keeps the pinned evaluation.
      const rankings = modelGroup.strategySource !== 'reviewed' ? undefined : evaluateEffortRankings(tree, members, { sources, endpointIds, strategy: strategyFacts,
        acceptedEfforts: (member) => {
          const candidate = candidates.find((entry) => entry.group.canonicalModelId === member.modelId);
          return candidate === undefined ? [] : groupClientProfile(candidate).reasoningEfforts;
        } });
      const efforts = rankings === undefined ? undefined : deepFreeze(rankings);
      const selection = efforts === undefined ? pinnedSelection : efforts.best.selection;
      // A member qualifies when any ranking holds it: a filter can admit one only at a lower effort.
      const qualifying = new Set([selection, ...(efforts === undefined ? [] : [efforts.other, efforts.disabled, ...efforts.byEffort.map((entry) => entry.ranking)].map((ranking) => ranking.selection))]
        .flatMap((ranking) => ranking.ranked.map((member) => member.modelId)));
      const handle = new CompiledPublicModelGroup({
        configurationRevision: compiled.revision,
        configurationContentDigest: detachedAuthorityDigest ?? authorityDigest ?? compiled.contentDigest,
        tenantId: compiled.tenantId,
        modelGroupId: modelGroup.modelGroupId,
        publicModelId: modelGroup.publicModelId,
        clientDialectId: dialect.clientDialectId,
        enabled: modelGroup.enabled,
        listed: modelGroup.discovery.listed,
        modelGroupStrategyId: strategy.modelGroupStrategyId,
        candidateGroupIds: candidates.map((candidate) => candidate.group.groupId),
      });
      if (detachedAuthorityDigest !== undefined) DETACHED_ROUTER_AUTHORITY.set(handle, detachedAuthorityDigest);
      APPROVED_MODEL_GROUPS.set(handle, Object.freeze({
        modelGroup, providerConfined: members.length === 0, dialect, candidates: Object.freeze(candidates.filter((candidate) => qualifying.has(candidate.group.canonicalModelId))),
        tree, selection, ...(efforts === undefined ? {} : { efforts }), ...(strategyErrors === undefined ? {} : { strategyErrors }),
      }));
      handles.push(handle);
    }
  }
  return Object.freeze(handles);
}

function inspectRanking(handle: CompiledPublicModelGroup) {
  const approved = APPROVED_MODEL_GROUPS.get(handle)!;
  const describe = (selection: ApprovedModelGroup['selection']) => ({
    order: selection.ranked.map((member) => member.modelId),
    explanation: selection.explanation,
    excluded: selection.excluded,
  });
  const describeEffort = (ranking: EffortRanking<StrategyTreeMember>) => ({ ...describe(ranking.selection), sends: ranking.sends, notes: ranking.notes });
  const { efforts } = approved;
  return {
    id: handle.clientDialectId,
    ranking: describe(approved.selection),
    ...(efforts === undefined ? {} : { efforts: {
      offered: efforts.offered, best: describeEffort(efforts.best), disabled: describeEffort(efforts.disabled), other: describeEffort(efforts.other),
      byEffort: efforts.byEffort.map(({ effort, ranking }) => ({ effort, ranking: describeEffort(ranking) })),
    } }),
  };
}

/** Non-executable baseline evidence: rankings already computed by normal Group admission. */
export function inspectAdmittedRouterRankings(plan: AdmittedCompiledGroupPlan) {
  const record = ADMITTED_PLANS.get(plan);
  if (record === undefined) throw new CompiledGroupError('Unknown admitted Group plan');
  return record.compilation.modelGroups.map((handle) => ({ modelGroupId: handle.modelGroupId, ...inspectRanking(handle) }));
}

/** Resolve and rank against an admitted catalogue without adding any address, handle or dispatch path. */
export function resolveShadowRouter(plan: AdmittedCompiledGroupPlan, catalogueRevision: string, facts: RouterSelectionFacts, definition: ShadowRouterDefinition):
  ShadowRouterUnavailable | { readonly state: 'resolved'; readonly row: CompiledModelGroup; readonly ambiguities: readonly ShadowRouterAmbiguity[]; readonly rankings: readonly ReturnType<typeof inspectRanking>[] } {
  const record = ADMITTED_PLANS.get(plan);
  if (record === undefined) throw new CompiledGroupError('Unknown admitted Group plan');
  const { modelGroupStrategies: registry, modelMetadata: metadata } = plan.createComposition();
  const binding = facts.revisionInputs;
  if (metadata === undefined || binding.modelMetadataContentDigest !== metadata.modelMetadataContentDigest
    || binding.configurationContentDigest !== plan.input.contentDigest || binding.catalogueRevision !== catalogueRevision) {
    return { state: 'unavailable', code: 'selection-facts', diagnostics: ['Selection facts do not match admitted authority'] };
  }
  const { modelGroupStrategyId, modelGroupStrategyVersion } = definition.strategyRef;
  const strategy = registry?.get(modelGroupStrategyId, modelGroupStrategyVersion);
  if (strategy === undefined || registry === undefined) return { state: 'unavailable', code: 'strategy', diagnostics: ['No matching reviewed strategy'] };
  const identity = reviewedModelGroupStrategyIdentity(strategy);
  const tree = parseStrategyTreeValue(compiledStrategyTree(identity), { publishedMetrics: metadata.publishedMetrics });
  if (!tree.success) return { state: 'unavailable', code: 'strategy', diagnostics: ['Invalid reviewed strategy for installed facts'] };
  const groups = record.compilation.byId;
  const result = resolveShadowRouterPool({ definition, strategy: identity, tree: tree.value, metadata, facts,
    groups: new Map([...groups].map(([id, handle]) => [id, handle.group])),
    deployments: new Map(plan.input.deployments.map((deployment) => [deployment.deploymentId, deployment])),
    modelGroupIds: new Set(plan.input.modelGroups?.map((row) => row.modelGroupId)),
  });
  if (result.state === 'unavailable') return result;
  return inspectShadowRouterRowRankings(plan, result.row, result.ambiguities);
}

export interface InstalledRouterAuthority {
  readonly schemaVersion: 'installed-router-authority.v1';
  readonly facts: RouterSelectionFacts;
  readonly definitions: readonly ShadowRouterDefinition[];
  readonly strategies: readonly (ModelGroupStrategy & { readonly strategyDigest: string })[];
}

/** Attach the separately build-validated router closure, never from caller options. */
export function admitInstalledRouters(base: AdmittedCompiledGroupPlan, catalogueRevision: string, artifact: InstalledRouterAuthority, closureDigest: string, effective = base, rebind: (id: string) => string = (id) => id) {
  const record = ADMITTED_PLANS.get(base);
  const execution = ADMITTED_PLANS.get(effective);
  if (record === undefined || execution === undefined) throw new CompiledGroupError('Unknown admitted Group plan');
  const composition = base.createComposition();
  const binding = artifact.facts.revisionInputs;
  if (artifact.schemaVersion !== 'installed-router-authority.v1' || binding.catalogueRevision !== catalogueRevision
    || binding.configurationContentDigest !== base.input.contentDigest
    || binding.modelMetadataContentDigest !== composition.modelMetadata?.modelMetadataContentDigest) {
    throw new CompiledGroupError('Installed routers do not match admitted authority');
  }
  const registry: TrustedModelGroupStrategyRegistry = {
    modelGroupStrategyRegistryContentDigest: closureDigest,
    strategies: artifact.strategies,
    get: (id, version) => artifact.strategies.find((strategy) => strategy.id === id && strategy.version === version),
  };
  const addresses = new Set([...execution.compilation.groups, ...execution.compilation.modelGroups].map((handle) =>
    handle instanceof CompiledPublicGroup ? handle.group.publicModelId : handle.publicModelId));
  const ids = new Set([...(effective.input.modelGroups ?? []).map((row) => row.modelGroupId)]);
  const groups = new Map([...execution.compilation.byId].map(([id, handle]) => [id, handle.group]));
  const deployments = new Map(effective.input.deployments.map((entry) => [entry.deploymentId, entry]));
  const handles: CompiledPublicModelGroup[] = [];
  const resolutions = artifact.definitions.map((definition) => {
    const { modelGroupId: id, publicModelId: address, strategyRef } = definition;
    if (ids.has(id) || groups.has(id) || addresses.has(address)) throw new CompiledGroupError('Installed router collides with an admitted identity');
    ids.add(id);
    addresses.add(address);
    const reviewed = registry.get(strategyRef.modelGroupStrategyId, strategyRef.modelGroupStrategyVersion);
    if (reviewed === undefined) throw new CompiledGroupError('Installed router lacks its reviewed strategy');
    const strategy = reviewedModelGroupStrategyIdentity(reviewed);
    const metadata = composition.modelMetadata!;
    const tree = parseStrategyTreeValue(compiledStrategyTree(strategy), { publishedMetrics: metadata.publishedMetrics });
    if (!tree.success) throw new CompiledGroupError('Installed router has an invalid reviewed strategy');
    const result = resolveShadowRouterPool({ definition, strategy, tree: tree.value, metadata, facts: artifact.facts,
      groups: new Map([...record.compilation.byId].map(([key, handle]) => [key, handle.group])),
      deployments: new Map(base.input.deployments.map((deployment) => [deployment.deploymentId, deployment])), modelGroupIds: ids,
    });
    if (result.state === 'unavailable') return { id, address, ...result };
    let row = result.row;
    if (effective !== base) {
      // A member stays on each client dialect whose Group is still enabled.
      const models = row.models.flatMap((member) => {
        const deploymentGroups = member.deploymentGroups.map((entry) => ({ ...entry, groupId: rebind(entry.groupId) }))
          .filter(({ groupId }) => groups.get(groupId)?.enabled === true);
        return deploymentGroups.length === 0 ? [] : [{ ...member, deploymentGroups }];
      });
      if (models.length === 0) return { id, address, state: 'unavailable' as const, code: 'no-candidates' as const };
      const maxRequestNativeAttempts = modelGroupAttemptBudgetMaximum(row.maxRequestNativeAttempts, definition.clientDialectIds.map((dialect) => models.flatMap((member) => member.deploymentGroups.filter((entry) => entry.clientDialectId === dialect).map(({ groupId }) => groups.get(groupId)!.totalNativeAttemptCeiling))).filter((ceilings) => ceilings.length > 0));
      row = { ...row, models, maxRequestNativeAttempts, clientDialects: projectModelGroupDialects({ ...row, models, maxRequestNativeAttempts, strategyRef }, strategy, groups, ids, deployments, (detail) => new CompiledGroupError(detail)) };
    }
    const approved = approveModelGroupRows([row], effective.input, execution.compilation.byId, registry, metadata,
      `${effective.input.contentDigest}:${closureDigest}`);
    if (approved.some((handle) => !hasQualifyingMember(APPROVED_MODEL_GROUPS.get(handle)!))) {
      return { id, address, state: 'unavailable' as const, code: 'ranking' as const };
    }
    handles.push(...approved);
    return { id, address, ...result, row, rankings: approved.map(inspectRanking) };
  });
  const modelGroups = Object.freeze([...execution.compilation.modelGroups, ...handles]);
  // A resolved router serves only the client dialects some member qualifies on.
  const unavailableRouters = new Map(resolutions.flatMap((result, index) => artifact.definitions[index]!.clientDialectIds
    .filter((clientDialectId) => result.state !== 'resolved' || !result.row.clientDialects.some((dialect) => dialect.clientDialectId === clientDialectId))
    .map((clientDialectId) => [addressKey({ tenantId: effective.input.tenantId, clientDialectId, publicModelId: result.address }),
      result.state === 'resolved' ? 'no-candidates' : result.code] as const)));
  const installedRouters = deepFreeze(resolutions.map((result, index) => ({ modelGroupId: result.id,
    publicModelId: result.address, clientDialectIds: [...artifact.definitions[index]!.clientDialectIds],
    ...(result.state === 'resolved' ? {} : { unavailableReason: result.code }),
  })));
  // An address release can retain the very same reviewed Group under a
  // member-only instance ID. Compare the reviewed binding, not its spelling.
  const reviewedIds = new Map([...record.compilation.byId.keys()].map((id) => [rebind(id), id]));
  const reviewedBinding = <T extends { readonly groupId: string }>(entry: T) => ({
    ...entry, groupId: reviewedIds.get(entry.groupId) ?? entry.groupId,
  });
  const review = deepFreeze({ closureDigest, routers: resolutions.map((entry) => entry.state === 'resolved'
    ? { id: entry.id, status: entry.state, row: { ...entry.row,
      models: entry.row.models.map((member) => ({ ...member, deploymentGroups: member.deploymentGroups.map(reviewedBinding) })),
      clientDialects: entry.row.clientDialects.map((dialect) => ({ ...dialect, candidates: dialect.candidates.map(reviewedBinding) })),
    }, rankings: entry.rankings }
    : { id: entry.id, status: entry.state, reason: entry.code }) });
  const plan = registeredPlan(effective.input, effective.createComposition(), Object.freeze({ ...execution.compilation, modelGroups, unavailableRouters, installedRouters, ...indexCompiledGroups(execution.compilation.groups, modelGroups) }), review);
  return Object.freeze({ plan, resolutions: deepFreeze(resolutions) });
}

/** Build output: the installed routers' approved rows over one build-validated Group index. Never caller input. */
export interface PrecomputedInstalledRouters {
  readonly schemaVersion: 'engine-router-index.v1';
  readonly configurationContentDigest: string;
  readonly closureDigest: string;
  readonly modelGroups: readonly (PrecomputedCompiledGroups['modelGroups'][number] & {
    readonly row: CompiledModelGroup;
    readonly detachedAuthority: string;
  })[];
  readonly unavailableRouters: readonly (readonly [string, string])[];
  readonly installedRouters: AdmittedCompiledGroupPlan['installedRouters'];
}

/** Run installed router admission offline and keep what serving reads, without the review. */
export function precomputeInstalledRouters(base: AdmittedCompiledGroupPlan, catalogueRevision: string, artifact: InstalledRouterAuthority, closureDigest: string): PrecomputedInstalledRouters {
  const { plan } = admitInstalledRouters(base, catalogueRevision, artifact, closureDigest);
  const own = new Set(ADMITTED_PLANS.get(base)!.compilation.modelGroups);
  const { compilation } = ADMITTED_PLANS.get(plan)!;
  return {
    schemaVersion: 'engine-router-index.v1',
    configurationContentDigest: base.input.contentDigest,
    closureDigest,
    modelGroups: compilation.modelGroups.filter((handle) => !own.has(handle)).map((handle) => {
      const { modelGroup, dialect, candidates, ...record } = APPROVED_MODEL_GROUPS.get(handle)!;
      return { handle, modelGroupId: modelGroup.modelGroupId, clientDialectId: dialect.clientDialectId,
        candidateGroupIds: candidates.map((group) => group.group.groupId), ...record, row: modelGroup, detachedAuthority: DETACHED_ROUTER_AUTHORITY.get(handle)! };
    }),
    unavailableRouters: [...compilation.unavailableRouters ?? []],
    installedRouters: plan.installedRouters,
  };
}

/**
 * Restore build-proven router admission over the plan it was precomputed on, as
 * `restoreBuildValidatedCompiledGroups` restores Groups: no resolution or ranking runs.
 */
export function restoreBuildValidatedInstalledRouters(base: AdmittedCompiledGroupPlan, index: PrecomputedInstalledRouters, closureDigest: string): AdmittedCompiledGroupPlan {
  const record = ADMITTED_PLANS.get(base);
  if (record === undefined) throw new CompiledGroupError('Unknown admitted Group plan');
  if (index.schemaVersion !== 'engine-router-index.v1' || index.closureDigest !== closureDigest || index.configurationContentDigest !== base.input.contentDigest) {
    throw new CompiledGroupError('Precomputed installed routers do not match admitted authority');
  }
  deepFreeze(index);
  const handles = index.modelGroups.map((entry) => {
    const handle = new CompiledPublicModelGroup(entry.handle);
    APPROVED_MODEL_GROUPS.set(handle, Object.freeze({ modelGroup: entry.row, providerConfined: entry.providerConfined,
      dialect: entry.row.clientDialects.find((dialect) => dialect.clientDialectId === entry.clientDialectId)!,
      candidates: Object.freeze(entry.candidateGroupIds.map((id) => record.compilation.byId.get(id)!)), tree: entry.tree, selection: entry.selection,
      ...(entry.efforts === undefined ? {} : { efforts: entry.efforts }),
      ...(entry.strategyErrors === undefined ? {} : { strategyErrors: entry.strategyErrors }) }));
    DETACHED_ROUTER_AUTHORITY.set(handle, entry.detachedAuthority);
    return handle;
  });
  const modelGroups = Object.freeze([...record.compilation.modelGroups, ...handles]);
  return registeredPlan(base.input, base.createComposition(), Object.freeze({ ...record.compilation, modelGroups,
    unavailableRouters: new Map(index.unavailableRouters), installedRouters: index.installedRouters,
    ...indexCompiledGroups(record.compilation.groups, modelGroups) }));
}

/** Rank an unaddressed row without registering it. Checkout diagnostics only. */
export function inspectShadowRouterRowRankings(plan: AdmittedCompiledGroupPlan, row: CompiledModelGroup, ambiguities: readonly ShadowRouterAmbiguity[] = []):
  ShadowRouterUnavailable | { readonly state: 'resolved'; readonly row: CompiledModelGroup; readonly ambiguities: readonly ShadowRouterAmbiguity[]; readonly rankings: readonly ReturnType<typeof inspectRanking>[] } {
  const record = ADMITTED_PLANS.get(plan);
  if (record === undefined) throw new CompiledGroupError('Unknown admitted Group plan');
  const { modelGroupStrategies: registry, modelMetadata: metadata } = plan.createComposition();
  if (registry === undefined) return { state: 'unavailable', code: 'strategy', diagnostics: ['No matching reviewed strategy'] };
  const handles = approveModelGroupRows([row], plan.input, record.compilation.byId, registry, metadata);
  const unranked = handles.filter((handle) => !hasQualifyingMember(APPROVED_MODEL_GROUPS.get(handle)!));
  if (unranked.length > 0) return { state: 'unavailable', code: 'ranking', diagnostics: unranked.map((handle) => `No ranked member on ${handle.clientDialectId}`), ambiguities };
  return { state: 'resolved', row, ambiguities, rankings: handles.map(inspectRanking) };
}

function compileGroups(input: unknown, options: CompileCompiledGroupsOptions): CompiledGroupCompilation {
  let compiled: CompiledProviderConfiguration;
  try {
    compiled = options.validator.validate(input, options.behaviors);
  } catch (error) {
    throw new CompiledGroupError(`compiled provider configuration is invalid${upstreamCapabilityFailure(error) === undefined ? '' : ': ' + upstreamCapabilityFailure(error)!.message}`, { cause: error });
  }
  if (compiled.revisionInputs.projectionContractRegistryDigest !== options.projections.projectionRegistryContentDigest) {
    throw new CompiledGroupError('compiled projection-contract registry digest does not match installed trusted projections');
  }
  if (compiled.revisionInputs.routingStrategyRegistryDigest !== options.routingStrategies.routingStrategyRegistryContentDigest) {
    throw new CompiledGroupError('compiled routing-strategy registry digest does not match installed trusted routing strategies');
  }
  if (compiled.revisionInputs.behaviorContractRegistry.contentDigest !== options.behaviors.behaviorRegistryContentDigest) {
    throw new CompiledGroupError('compiled behavior-contract registry digest does not match installed trusted behaviors');
  }

  let bindings: readonly CompiledAdapterBinding[];
  try {
    // Keep adapter callbacks on their own snapshot, as the former second
    // schema parse did, without repeating digest and semantic validation.
    bindings = compileValidatedCatalogueAdapterBindings(structuredClone(compiled), options.adapters, options.behaviors);
  } catch (error) {
    throw new CompiledGroupError(`compiled deployment bindings are not admitted${upstreamCapabilityFailure(error) === undefined ? '' : ': ' + upstreamCapabilityFailure(error)!.message}`, { cause: error });
  }
  const bindingsByDeployment = new Map(bindings.map((binding) => [binding.deployment.deploymentId, binding]));
  const parameterDomains = new Map(compiled.parameterDomainDefinitions.map((domain) => [domain.parameterDomainId, domain]));
  // Every Group's private record reads the same frozen copy of the configuration's
  // definitions: copying them all once per Group made compilation quadratic.
  const approvedDefinitions = Object.freeze({
    behaviorContracts: new Map(compiled.behaviorContractDefinitions.map((definition) => [definition.behaviorContractId, deepFreeze(structuredClone(definition))] as const)),
    parameterDomains: new Map(compiled.parameterDomainDefinitions.map((definition) => [definition.parameterDomainId, deepFreeze(structuredClone(definition))] as const)),
  });
  const groups: CompiledPublicGroup[] = [];
  for (const group of compiled.deploymentGroups) {
    // Historical snapshots remain readable for fingerprint comparisons.
    // Only a reviewed translation can authorize serving hosted search.
    for (const decision of singleWireOperation(group).fidelityAdmission.degradationDecisions) {
      if (decision.when.semanticFeatureId === 'operational.hosted-tool-access' && !searchTranslation(decision)) {
        throw new CompiledGroupError(`Group ${group.groupId} may only translate hosted web search`);
      }
    }
    const routingStrategy = options.routingStrategies.get(
      group.routingStrategy.routingStrategyId,
      group.routingStrategy.routingStrategyVersion,
    );
    if (routingStrategy === undefined || !sameJson(routingStrategy, group.routingStrategy)) {
      throw new CompiledGroupError(`Group ${group.groupId} does not match its trusted routing strategy`);
    }
    const projection = options.projections.get(
      group.projectionContract.trustedImplementationId,
      group.projectionContract.trustedImplementationVersion,
    );
    if (
      projection === undefined
      || projection.implementationId !== group.projectionContract.trustedImplementationId
      || projection.implementationVersion !== group.projectionContract.trustedImplementationVersion
    ) {
      throw new CompiledGroupError(`Group ${group.groupId} selects an unknown trusted projection implementation`);
    }
    try {
      projection.assertProjection({ tenantId: compiled.tenantId, group, projection: group.projectionContract });
    } catch (error) {
      throw new CompiledGroupError(`Group ${group.groupId} does not match its trusted projection implementation`, { cause: error });
    }
    assertClosedBehaviorBindings(compiled, group, options.behaviors);
    const members = group.deploymentIds.map((deploymentId) => {
      const binding = bindingsByDeployment.get(deploymentId);
      if (binding === undefined) throw new CompiledGroupError(`Group ${group.groupId} references an unadmitted deployment ${deploymentId}`);
      assertBoundOperation(group, group.projectionContract, binding, parameterDomains);
      return Object.freeze({ deploymentId, binding });
    });
    const memberOperations = members.map((member) => member.binding.deployment.operations.find((operation) => operation.operationId === singleWireOperation(group).operationId)!);
    if (
      !fidelityAdmissionWithinMembers(singleWireOperation(group).fidelityAdmission, memberOperations.map((operation) => memberFidelityAdmission(operation.fidelityAdmission, group.projectionContract.fidelityCeiling)))
      || (singleWireOperation(group).reviewedDegradationApprovals ?? []).some((decision) => !memberOperations.some((operation) => operation.reviewedDegradationApprovals?.some((candidate) => sameJson(candidate, decision))))
    ) {
      throw new CompiledGroupError(`Group ${group.groupId} admits fidelity no member admits`);
    }
    for (const selected of singleWireOperation(group).effectiveBehaviorBindings) {
      const matching = members.flatMap((member) => member.binding.deployment.operations
        .filter((operation) => operation.operationId === singleWireOperation(group).operationId)
        .flatMap((operation) => operation.effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId === selected.behaviorContractId)));
      const definition = compiled.behaviorContractDefinitions.find((candidate) => candidate.behaviorContractId === selected.behaviorContractId);
      if (matching.length === 0 || selected.parameterBindings.some((parameter) => {
        if (definition?.capabilityId === PROVIDER_MANAGED_NAMED_FALLBACK && SHARED_FALLBACK_TARGET_PARAMETERS.includes(parameter.parameterId)) return false;
        const domain = parameterDomains.get(parameter.parameterDomainId);
        const domains = matching.flatMap((binding) => binding.parameterBindings
          .filter((candidate) => candidate.parameterId === parameter.parameterId)
          .flatMap((candidate) => {
            const memberDomain = parameterDomains.get(candidate.parameterDomainId);
            return memberDomain === undefined || memberDomain.parameterId !== parameter.parameterId ? [] : [memberDomain.domain];
          }));
        return domain === undefined || !isParameterDomainCovered(domain.domain, domains);
      })) throw new CompiledGroupError(`Group ${group.groupId} exceeds its admitted member behavior union`);
    }
    // The schema validator proves the complete compiler derivation. Repeat
    // the load-bearing routing bounds against the installed strategy here so
    // a custom validator cannot smuggle executable retry/fallback authority.
    const memberCapacity = members.reduce((sum, member) => sum + member.binding.deployment.limits.maxNativeAttempts, 0);
    if (
      group.totalNativeAttemptCeiling !== group.routing.maxTotalNativeAttempts
      || group.totalNativeAttemptCeiling > memberCapacity
      || group.totalNativeAttemptCeiling > routingStrategy.maximumNativeAttempts
      || group.routing.withinGroupRetryableFailureClasses.some((failure) => !routingStrategy.withinGroupRetryableFailureClasses.includes(failure))
      || group.routing.fallbackRules.some((rule) => !routingStrategy.fallbackEligibleFailureClasses.includes(rule.failureClassId))
      || (group.routing.fallbackRules.length > 0 && group.routing.maxRequestNativeAttempts === undefined)
      || (group.routing.maxRequestNativeAttempts !== undefined && group.routing.maxRequestNativeAttempts < group.totalNativeAttemptCeiling)
      // A follow-up turn's in-place retries stay inside the strategy's attempt maximum, and are not combined with
      // cross-group fallback.
      || (routingStrategy.followUpRetry !== undefined && (
        group.totalNativeAttemptCeiling * routingStrategy.followUpRetry.attemptsPerDeployment > routingStrategy.maximumNativeAttempts
        || group.routing.fallbackRules.length > 0
      ))
    ) {
      throw new CompiledGroupError(`Group ${group.groupId} has routing outside its trusted strategy and member ceiling`);
    }
    groups.push(approvedGroup(
      compiled.revision,
      compiled.contentDigest,
      compiled.tenantId,
      group,
      projection,
      members,
      compiled.behaviorContractDefinitions,
      compiled.parameterDomainDefinitions,
      approvedDefinitions,
    ));
  }
  const modelGroups = approvedModelGroups(compiled, groups, options);
  return Object.freeze({
    input: compiled,
    // This identity is taken from the exact validator result whose deployments
    // and Groups were admitted above. Gateways must not infer tenant authority
    // from a non-empty inventory: an empty, sealed configuration is valid.
    identity: Object.freeze({
      tenantId: compiled.tenantId,
      configurationRevision: compiled.revision,
      configurationContentDigest: compiled.contentDigest,
    }),
    groups: Object.freeze(groups),
    modelGroups,
    ...indexCompiledGroups(groups, modelGroups),
  });
}

function continuationNamespace(group: CompiledPublicGroup, slice: CompiledGroupOperation): string {
  // A lease must not survive a compiled replacement, even when its public
  // alias and deployment happen to be unchanged. Core additionally pins the
  // selected route's deployment identity inside the lease itself.
  return [
    'compiled', group.configurationRevision, group.tenantId,
    group.group.clientDialectId, group.group.groupId,
    slice.continuationDomainId, group.group.continuationPolicyId,
  ].join('\0');
}

function routerErrorData(error: unknown): RouterErrorData | undefined {
  return extractRouterErrorData(error);
}

/** Only failures another member could serve are admitted to compiled routing. */
/**
 * Whether a Group's members span continuation domains (Gemini on Google AI
 * Studio beside Vertex). Each host refuses the other's signature, and such a
 * Group retries that refusal on a member of another domain.
 */
function membersSpanContinuationDomains(group: CompiledPublicGroup, members: readonly CompiledGroupMember[]): boolean {
  if (!mixesContinuationDomains(singleWireOperation(group.group).providerDialectId)) return false;
  const domains = new Set(members.map((member) => member.binding.deployment.operations
    .find((operation) => operation.operationId === singleWireOperation(group.group).operationId)?.continuationDomainId));
  return domains.size > 1;
}

/** One inspection's readiness answers, by tenant and deployment. */
type DiscoverableMemo = Map<string, boolean>;

function compiledFailure(error: unknown): CompiledFailureClass | undefined {
  const data = routerErrorData(error);
  if (data === undefined) return undefined;
  if (data.kind === 'AllRoutesFailed') {
    const last = data.attempts.at(-1)?.error;
    return last === undefined ? undefined : compiledFailure(new RouterError(last));
  }
  if (data.kind === 'Network') {
    if (data.subkind === 'Abort') return undefined;
    return data.subkind === 'Timeout' ? 'timeout' : 'transport-error';
  }
  if (data.kind !== 'Provider' || data.invalidResponse === true) return undefined;
  if (data.subkind === 'RateLimit') return 'rate-limited';
  if (data.subkind === 'ServerError' || data.subkind === 'ServiceUnavailable') return 'provider-unavailable';
  if (isCredentialFault(data) || isProviderAccountRefusal(data)) return 'provider-unavailable';
  return undefined;
}

/**
 * Attempts charge every enclosing budget: a ModelGroup member's own cap sits
 * inside the ModelGroup's request budget.
 */
interface RequestAttemptBudget {
  readonly maximum: number;
  used: number;
  readonly parent?: RequestAttemptBudget;
}

// A preserved native request must match the projection it was admitted
// through, under the public model the caller addressed, and the projection of
// each Group that then serves it.
function assertPreservedFor(request: CanonicalResponseRequest, group: CompiledPublicGroup, admittedAs?: string): void {
  if (nativeRequestPreservation(request) === undefined) return;
  try {
    assertNativeRequestPreservation(request, {
      clientDialectId: group.group.clientDialectId,
      requestContractId: group.group.projectionContract.requestContractId,
    }, admittedAs);
  } catch {
    throw unsupportedRequestError(admittedAs === undefined
      ? 'native request preservation is incompatible with this serving Group'
      : 'native request preservation is incompatible with the admitted public Group');
  }
}

function memberProvider(member: { readonly binding: { readonly deployment: CompiledDeployment } }): string {
  return member.binding.deployment.providerId;
}

/** Native calls each request has made, keyed by its outermost budget. */
const NATIVE_CALLS = new WeakMap<RequestAttemptBudget, { count: number }>();

function requestRoot(budget: RequestAttemptBudget): RequestAttemptBudget {
  return budget.parent === undefined ? budget : requestRoot(budget.parent);
}

/** The native calls the request a budget belongs to has made: first calls, in-place retries and key moves. */
function nativeCalls(budget: RequestAttemptBudget): number {
  return NATIVE_CALLS.get(requestRoot(budget))?.count ?? 0;
}

function countNativeCall(budget: RequestAttemptBudget): void {
  const root = requestRoot(budget);
  const calls = NATIVE_CALLS.get(root);
  if (calls === undefined) NATIVE_CALLS.set(root, { count: 1 });
  else calls.count += 1;
}

/** Whether a budget, or one above it, is spent, or its request has made the most native calls any request may. */
function budgetExhausted(budget: RequestAttemptBudget): boolean {
  return budget.used >= budget.maximum || (budget.parent !== undefined && budgetExhausted(budget.parent))
    || (budget.parent === undefined && nativeCalls(budget) >= MAX_NATIVE_CALLS_PER_REQUEST);
}

function chargeBudget(budget: RequestAttemptBudget): void {
  budget.used += 1;
  if (budget.parent !== undefined) chargeBudget(budget.parent);
}

/** Whether one more provider attempt fits the request's budget, every budget above it, and the current Group's. */
function attemptLeft(requestBudget: RequestAttemptBudget, groupBudget: RequestAttemptBudget): boolean {
  return !budgetExhausted(requestBudget) && groupBudget.used < groupBudget.maximum;
}

/** One visit to a deployment, or one key move inside it: it is charged to every budget and is a native call. */
function chargeAttempt(requestBudget: RequestAttemptBudget, groupBudget: RequestAttemptBudget): void {
  chargeBudget(requestBudget);
  groupBudget.used += 1;
  countNativeCall(requestBudget);
}

/**
 * A failure that says something about the key that sent the request: a rate
 * limit, a refused credential, or a refused account. A server error, a
 * timeout or a transport error says nothing about the key. A malformed
 * response is left to the caller's failure-class test, which gives it none.
 */
function keyScopedFailure(error: unknown): boolean {
  const data = routerErrorData(error);
  return data?.kind === 'Provider' && (data.subkind === 'RateLimit' || isCredentialFault(data) || isProviderAccountRefusal(data));
}

/**
 * The failure class a key move is gated on. The credential-fault marker wins
 * over the provider client's own class, so a marked rate limit is a refused
 * credential here. Every other decision reads `compiledFailure`.
 */
function keyMoveFailure(error: unknown): CompiledFailureClass | undefined {
  const data = routerErrorData(error);
  return data?.kind === 'Provider' && data.credentialFault === true && data.invalidResponse !== true ? 'provider-unavailable' : compiledFailure(error);
}

/** One attempt on one key: its provider, and the function it reports through where the key's health is tracked. */
interface KeyedAttempt {
  readonly provider: ProviderClient;
  readonly report: KeyAttempt | undefined;
}

/** The keys one call into a deployment walks: what its first attempt reports through, and the key it moves to next, if one is left. */
interface KeyWalk {
  readonly report: KeyAttempt | undefined;
  next(): KeyedAttempt | undefined;
}

function reportKeyFailure(report: KeyAttempt | undefined, error: unknown): void {
  const data = routerErrorData(error);
  report?.(data === undefined ? undefined : { error: data });
}

/**
 * One deployment's provider over several keys, tried in order. A failure
 * `mayMove` admits moves to the next key, which spends the attempt `charge`
 * takes; any other failure stands as the deployment's. A stream that has
 * sent an event stays on its key. A count uses the first key only. Where key
 * health is tracked, each attempt reports its outcome: a buffered response or
 * a stream's first event is the key working, and a stream that ends without
 * an event says nothing of its key.
 */
function candidateProvider(first: ProviderClient, walk: () => KeyWalk, mayMove: (error: unknown) => boolean, charge: () => void, onRetry?: (error: RouterErrorData) => void): ProviderClient {
  const following = (keys: KeyWalk, error: unknown): KeyedAttempt | undefined => {
    if (!mayMove(error)) return undefined;
    // Picked and built before the attempt is charged, so a key whose provider cannot be built costs nothing.
    const next = keys.next();
    if (next !== undefined) {
      charge();
      const data = routerErrorData(error);
      if (data !== undefined) {
        try { onRetry?.(data); } catch { /* observation cannot change execution */ }
      }
    }
    return next;
  };
  return {
    ...first,
    ...(first.invoke === undefined ? {} : {
      invoke: async (...args: Parameters<NonNullable<ProviderClient['invoke']>>) => {
        const keys = walk();
        for (let attempt: KeyedAttempt = { provider: first, report: keys.report }; ;) {
          try {
            const result = await attempt.provider.invoke!.call(attempt.provider, ...args);
            attempt.report?.({ ok: true });
            return result;
          } catch (error) {
            reportKeyFailure(attempt.report, error);
            const next = following(keys, error);
            if (next === undefined) throw error;
            attempt = next;
          }
        }
      },
    }),
    ...(first.streamEvents === undefined ? {} : {
      streamEvents: async function* (...args: Parameters<NonNullable<ProviderClient['streamEvents']>>) {
        const [request, context] = args;
        const capture = context.captureRawEvent;
        const keys = walk();
        for (let attempt: KeyedAttempt = { provider: first, report: keys.report }; ;) {
          const { provider, report } = attempt;
          // Only the key that serves reaches the caller's audit record.
          const held: unknown[] = [];
          let started = false;
          // A stream has an outcome by its first event, so one its caller then stops reading holds no trial.
          const start = (outcome?: { readonly ok: true }): void => {
            started = true;
            report?.(outcome);
            for (const raw of held.splice(0)) capture?.(raw);
          };
          try {
            for await (const event of provider.streamEvents!.call(provider, request, capture === undefined ? context : {
              ...context, captureRawEvent: (raw: unknown) => { if (started) capture(raw); else held.push(raw); },
            })) {
              if (!started) start({ ok: true });
              yield event;
            }
            if (!started) start();
            return;
          } catch (error) {
            reportKeyFailure(report, error);
            const next = started ? undefined : following(keys, error);
            if (next === undefined) throw error;
            attempt = next;
          }
        }
      },
    }),
  };
}

/** A count on a pooled key: it claims no trial and is never refused, and reports its outcome as any attempt does. */
function countingProvider(provider: ProviderClient, attempt: () => KeyAttempt | undefined): ProviderClient {
  const count = provider.countInputTokens;
  if (count === undefined) return provider;
  return {
    ...provider,
    countInputTokens: async (...args: Parameters<NonNullable<ProviderClient['countInputTokens']>>) => {
      const report = attempt();
      try {
        const counted = await count.call(provider, ...args);
        report?.({ ok: true });
        return counted;
      } catch (error) {
        reportKeyFailure(report, error);
        throw error;
      }
    },
  };
}

// The OpenAI client deliberately never lifts `error.code` into public error
// data, so the code is read here from the captured upstream body instead.
function upstreamErrorCode(data: ProviderErrorData): unknown {
  if (data.upstream === undefined || data.upstream.truncated === true) return undefined;
  try {
    const body: unknown = JSON.parse(data.upstream.body);
    const error = body !== null && typeof body === 'object' ? (body as { readonly error?: unknown }).error : undefined;
    return error !== null && typeof error === 'object' ? (error as { readonly code?: unknown }).code : undefined;
  } catch {
    return undefined;
  }
}

// A context-length refusal is a ModelGroup failure class only on an HTTP 400
// that carries the provider's own exact signal, looked up by the trusted
// implementation that sent the attempt. Any other implementation, a generic
// 400 and every locally raised error stay terminal.
const CONTEXT_LENGTH_REFUSALS: Readonly<Record<string, (data: ProviderErrorData) => boolean>> = Object.freeze({
  'openai.direct': (data) => upstreamErrorCode(data) === 'context_length_exceeded',
  'anthropic.direct': (data) => data.providerType === 'invalid_request_error'
    && /^prompt is too long\b/u.test(data.upstream?.message ?? ''),
  'google.direct': (data) => data.providerType === 'INVALID_ARGUMENT'
    && /^The input token count \(\d+\) exceeds the maximum number of tokens allowed \(\d+\)\.?$/u.test(data.upstream?.message ?? ''),
});

function contextLengthRefusal(error: unknown, deployment: CompiledDeployment | undefined): boolean {
  if (deployment === undefined || !Object.hasOwn(CONTEXT_LENGTH_REFUSALS, deployment.trustedImplementationId)) return false;
  const data = routerErrorData(error);
  const provider = data?.kind === 'AllRoutesFailed' ? data.attempts.at(-1)?.error : data;
  return provider?.kind === 'Provider'
    && provider.statusCode === 400
    && provider.upstream !== undefined
    && provider.invalidResponse !== true
    && CONTEXT_LENGTH_REFUSALS[deployment.trustedImplementationId]!(provider);
}

function modelGroupFailure(error: unknown, deployment: CompiledDeployment | undefined): ModelGroupFailureClass | undefined {
  return compiledFailure(error) ?? (contextLengthRefusal(error, deployment) ? 'context-length-exceeded' : undefined);
}

function modelGroupNamespace(handle: CompiledPublicModelGroup): string {
  // Disjoint from every DeploymentGroup namespace by its first element.
  return [
    'compiled-model-group', handle.configurationRevision, handle.tenantId,
    handle.clientDialectId, handle.modelGroupId,
  ].join('\0');
}

const DETACHED_ROUTER_AUTHORITY = new WeakMap<CompiledPublicModelGroup, string>();

function routerContinuationStore(store: ContinuationLeaseStore, handle: CompiledPublicModelGroup | undefined): ContinuationLeaseStore {
  const authority = handle === undefined ? undefined : DETACHED_ROUTER_AUTHORITY.get(handle);
  if (authority === undefined) return store;
  // Stable ownership lookup: an owned stale hit must not become an unleased call.
  return {
    put: (lease) => store.put({ ...lease, routerAuthority: authority }),
    consume: (lookup) => store.consume(lookup),
    async resolve(lookup) {
      const leases = await store.resolve(lookup);
      if (leases.some((lease) => lease.routerAuthority !== authority)) {
        throw new CompiledGroupError('detached router continuation authority changed', { kind: 'UnsupportedRequest', publicReason: 'continuation-state-unavailable' });
      }
      return leases;
    },
  };
}

// The same rule a DeploymentGroup applies to a requested policy: best effort
// clamps to strict on a strict-only candidate, and any other unadmitted
// policy leaves the candidate out.
function candidateFidelityPolicy(group: CompiledPublicGroup, requested: FidelityPolicy): FidelityPolicy | undefined {
  const modes = singleWireOperation(group.group).fidelityAdmission.requestModes;
  if (modes.includes(requested)) return requested;
  return requested === 'best_effort' && modes.includes('strict') ? 'strict' : undefined;
}

/**
 * The policy a router candidate serves a request under, and the request it
 * prepares. A caller who named no policy is served as a direct request to
 * that candidate's Group would be: under the Group's own default, through its
 * default-eligible decisions only (the request stays unmarked, so preparation
 * applies the Group's default). A named policy clamps as the Group would.
 */
function candidateAdmission(candidate: CompiledPublicGroup, request: CanonicalResponseRequest): { readonly policy: FidelityPolicy | undefined; readonly request: CanonicalResponseRequest } {
  if (request.fidelity === undefined) return { policy: singleWireOperation(candidate.group).fidelityAdmission.defaultMode, request };
  const policy = candidateFidelityPolicy(candidate, request.fidelity);
  return { policy, request: carryRequestAdmission(request, { ...request, fidelity: policy ?? request.fidelity }) };
}

function searchRefusal(error: unknown): error is CompiledGroupError {
  return error instanceof CompiledGroupError && (error.publicReason === 'web-search-unsupported' || error.publicReason === 'cached-web-search-only');
}

function admissionRefusalCode(error: unknown): string {
  if (error instanceof FidelityError) return 'fidelity_unsupported';
  if (error instanceof CompiledGroupError) return error.publicReason ?? (error.kind === 'Request' ? 'invalid_request' : 'unsupported_request');
  return 'refused';
}

// A Request refusal can be candidate-specific too (a control only one native
// protocol carries), so it skips like any other; a request malformed for
// every candidate still gets the first authored candidate's own refusal.
function admissionRefusal(error: unknown): boolean {
  return error instanceof FidelityError
    || (error instanceof GatewayError && error.kind === 'CapabilityUnsupported')
    || (error instanceof CompiledGroupError && (error.kind === 'UnsupportedRequest' || error.kind === 'Request'));
}

/** A refusal raised before any native attempt: admission's, or core's request-phase fidelity check. */
function preDispatchRefusal(error: unknown): boolean {
  return (error instanceof FidelityError && error.phase === 'request') || admissionRefusal(error);
}

/** Whether a Group would have to keep, as canonical history, a stored turn too large for its record. */
function storedTurnTooLarge(group: CompiledPublicGroup, context: CompiledExecutionContext): boolean {
  return context.storedTurnExceedsCanonicalHistory === true && group.group.continuationPolicyId === 'canonical-history';
}

const INPUT_MODALITY_REASONS = Object.freeze({
  'input.image': 'image-input-unsupported',
  'input.file': 'document-input-unsupported',
  'input.audio': 'audio-input-unsupported',
  'input.video': 'video-input-unsupported',
} as const);

/**
 * Names the input kind the addressed model lacks. A Group that binds the kind
 * but has no member admitting the whole request keeps the generic refusal,
 * since the kind alone is not what it lacks.
 */
function inputModalityRefusal(capabilityId: keyof typeof INPUT_MODALITY_REASONS) {
  return (group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): GatewayError => group.group.capabilities.includes(capabilityId)
    ? new GatewayError('CapabilityUnsupported', 'request is not supported')
    : new CompiledInputModalityRefusal(INPUT_MODALITY_REASONS[capabilityId], group.group.publicModelId,
      capabilityId === 'input.file' ? requestedDocumentType(request, slice.providerDialectId) : undefined);
}

export type CompiledInputModalityReason = typeof INPUT_MODALITY_REASONS[keyof typeof INPUT_MODALITY_REASONS];

/** A refusal that names the public model addressed and the input it cannot take. */
export class CompiledInputModalityRefusal extends GatewayError {
  readonly publicReason: CompiledInputModalityReason;
  /** Catalogue authority, never caller text. */
  readonly publicModelId: string;
  /** A validated MIME token from the request, when one was declared. */
  readonly mediaType: string | undefined;

  constructor(publicReason: CompiledInputModalityReason, publicModelId: string, mediaType?: string) {
    super('CapabilityUnsupported', 'request is not supported');
    this.publicReason = publicReason;
    this.publicModelId = publicModelId;
    this.mediaType = mediaType;
  }
}

/** The same refusal under the public model the caller addressed, such as a ModelGroup alias. */
function addressedRefusal<T>(error: T, publicModelId: string | undefined): T | CompiledInputModalityRefusal {
  return publicModelId !== undefined && error instanceof CompiledInputModalityRefusal && error.publicModelId !== publicModelId
    ? new CompiledInputModalityRefusal(error.publicReason, publicModelId, error.mediaType)
    : error;
}

/**
 * The refusal a ModelGroup answers with when no candidate can serve: that of
 * the candidate first in authored order, so the answer does not depend on how
 * the strategy ranked the candidates.
 */
/**
 * Refusals a ModelGroup walk answers with in place of an unavailable ranking:
 * the walk may still try its reasoning-off ranking, as for NotFound.
 */
const unreadyWalkRefusals = new WeakSet<object>();

function markUnreadyWalkRefusal<T>(error: T): T {
  if (typeof error === 'object' && error !== null) unreadyWalkRefusals.add(error);
  return error;
}

function unreadyWalkRefusal(error: unknown): boolean {
  return typeof error === 'object' && error !== null && unreadyWalkRefusals.has(error);
}

class AuthoredFirstRefusal {
  readonly #authored: readonly CompiledPublicGroup[];
  #first: { readonly index: number; readonly error: unknown } | undefined;

  constructor(authored: readonly CompiledPublicGroup[]) {
    this.#authored = authored;
  }

  note(candidate: CompiledPublicGroup, error: unknown): void {
    const index = this.#authored.indexOf(candidate);
    if (this.#first === undefined || index < this.#first.index) this.#first = { index, error };
  }

  get refused(): { readonly error: unknown } | undefined {
    return this.#first;
  }
}

/** An earlier ModelGroup member's failure, kept beside the failure that ended the walk. */
export interface EarlierWalkFailure {
  readonly model: string;
  readonly error: unknown;
}

const earlierWalkFailures = new WeakMap<object, EarlierWalkFailure>();

/**
 * The fallback-class failure of an earlier member when a later member's own
 * failure, such as a provider 400, ended the walk. The later failure still
 * decides the answer; the earlier one is reported beside it, not hidden.
 */
export function earlierWalkFailure(error: unknown): EarlierWalkFailure | undefined {
  return typeof error === 'object' && error !== null ? earlierWalkFailures.get(error) : undefined;
}

/**
 * What a ModelGroup walk that every candidate failed answers with: the last
 * provider failure, or, when no candidate reached a provider, the authored-first
 * refusal, as admission answers when none admits. A tool turn too large for a
 * candidate's custody record comes first: smaller files would let it serve.
 * Where that refusal is for key cooling, it speaks for every candidate that
 * was refused for it.
 */
class WalkFailures {
  #lastAttempted: { readonly model: string; readonly error: unknown } | undefined;
  #tooLargeToKeep: { readonly error: unknown } | undefined;
  readonly #refusals: AuthoredFirstRefusal;
  readonly #cooling: CoolingRefusals;
  readonly #handle: CompiledPublicModelGroup;

  constructor(handle: CompiledPublicModelGroup, authored: readonly CompiledPublicGroup[], now: () => number) {
    this.#handle = handle;
    this.#refusals = new AuthoredFirstRefusal(authored);
    this.#cooling = new CoolingRefusals(now);
  }

  record(scope: ModelGroupScope, candidate: CompiledPublicGroup, error: unknown): void {
    if (scope.lastDeployment !== undefined) this.#lastAttempted = { model: candidate.group.publicModelId, error };
    else if (error instanceof PublicToolTurnTooLargeError) this.#tooLargeToKeep ??= { error };
    else {
      this.#refusals.note(candidate, error);
      this.#cooling.note(error);
    }
  }

  /** The failure that ends the walk, carrying the last attempted member's earlier failure. */
  ending(error: unknown): unknown {
    const earlier = this.#lastAttempted;
    if (earlier !== undefined && typeof error === 'object' && error !== null && error !== earlier.error) earlierWalkFailures.set(error, earlier);
    return error;
  }

  surfaced(): unknown {
    const attempted = this.#lastAttempted ?? this.#tooLargeToKeep;
    if (attempted !== undefined) return attempted.error;
    return this.#cooling.surfaced(this.#refusals.refused?.error, this.#handle.publicModelId, `ModelGroup ${this.#handle.modelGroupId}`);
  }
}

/**
 * The account a provider file ID lives in: the provider and the credential
 * the route reaches it through, whatever API of that provider serves the
 * request, so one OpenAI account over Chat and Responses is one account.
 */
function fileReferenceAccount(deployment: CompiledDeployment, candidateId?: string): string {
  return JSON.stringify([
    deployment.providerId, deployment.providerTenantId,
    deployment.credentialResolverRef.kind, deployment.credentialResolverRef.reference, deployment.providerApiOrigin,
    ...(deployment.slots === undefined ? [] : [canonicalJson(deployment.slots as JsonValue), canonicalJson(deployment.slotResolverRefs ?? null)]),
    // Each listed key is treated as its own provider account.
    ...(candidateId === undefined ? [] : [{ candidateId }]),
  ]);
}

type FileReferenceRefusalCode = 'router.file_reference.incompatible_route' | 'router.file_reference.ambiguous_owner' | 'router.file_reference.affinity_conflict';

function fileReferenceRefusal(code: FileReferenceRefusalCode, references: readonly RequestedFileReference[], reason: string): CompiledFidelityRefusal {
  const [first, ...rest] = references.map((reference) => reference.path);
  return new CompiledFidelityRefusal([{
    code, path: first ?? '$', feature: 'provider file reference', fidelity: 'unsupported', reason,
    ...(rest.length === 0 ? {} : { relatedPaths: rest }),
  }], code === 'router.file_reference.ambiguous_owner' ? 'file-reference-ambiguous-owner' : 'file-reference-incompatible-route');
}

function credentialKey(deployment: CompiledDeployment, candidateId?: string): string {
  return JSON.stringify([
    deployment.providerApiId, deployment.providerApiOrigin, deployment.providerTenantId,
    deployment.credentialResolverRef.kind, deployment.credentialResolverRef.reference,
    ...(deployment.slots === undefined ? [] : [canonicalJson(deployment.slots as JsonValue), canonicalJson(deployment.slotResolverRefs ?? null)]),
    ...(candidateId === undefined ? [] : [{ candidateId }]),
  ]);
}

// The deployment part of a provider key's health id on one deployment: the
// upstream a member reaches, not the configuration revision it was published
// in, so an unrelated publication keeps its keys' health, and replicas on
// different revisions of the same deployment share it.
function healthKey(tenantId: string, deployment: CompiledDeployment): string {
  return JSON.stringify([
    tenantId, deployment.deploymentId, deployment.endpointId, deployment.providerTenantId,
    deployment.providerApiOrigin, deployment.upstreamModelId,
    deployment.credentialResolverRef.kind, deployment.credentialResolverRef.reference,
    ...(deployment.wireModelId === undefined ? [] : [deployment.wireModelId]),
    ...(deployment.nativeTransport === undefined ? [] : [canonicalJson(deployment.nativeTransport as JsonValue)]),
    ...(deployment.modelPathSegments === undefined ? [] : [deployment.modelPathSegments]),
    ...(deployment.slots === undefined ? [] : [canonicalJson(deployment.slots as JsonValue), canonicalJson(deployment.slotResolverRefs ?? null)]),
  ]);
}

/**
 * The ids one provider key's health is kept under for a deployment: the key
 * across every deployment of its credential slot, and the key on this
 * deployment. Each ends in the key's health generation, so a replaced or
 * re-enabled key starts with no state.
 */
function keyHealthIds(tenantId: string, deployment: CompiledDeployment, key: Pick<CompiledCredentialCandidate, 'candidateId' | 'healthGeneration'>) {
  const deploymentId = healthKey(tenantId, deployment);
  const { kind, reference } = deployment.credentialResolverRef;
  return {
    slot: JSON.stringify(['key', tenantId, kind, reference, key.candidateId, key.healthGeneration]),
    route: JSON.stringify(['key', deploymentId, key.candidateId, key.healthGeneration]),
  };
}

/**
 * What holds a provider key back on one deployment, read without claiming
 * anything: `until`, the later end of its running cooldowns; `held`, another
 * attempt is its recovery trial.
 */
function keyRouteHealth(snapshot: HealthSnapshot, ids: ReturnType<typeof keyHealthIds>): { readonly until: number | undefined; readonly held: boolean } {
  const scopes = [snapshot.get(ids.slot), snapshot.get(ids.route)];
  const running = scopes.flatMap((scope) => scope?.cooledDown === true && scope.trialHeld !== true && scope.cooledDownUntil !== undefined ? [scope.cooledDownUntil] : []);
  return {
    until: running.length === 0 ? undefined : Math.max(...running),
    held: scopes.some((scope) => scope?.trialHeld === true),
  };
}

function fitPreferredMembers(
  request: CanonicalResponseRequest,
  members: readonly CompiledGroupMember[],
  selection: {
    readonly purpose: 'execute' | 'count';
    readonly pinnedDeploymentId: string | undefined;
    readonly lookupReferences: CompiledExecutionContext['lookupReferences'];
  },
): readonly CompiledGroupMember[] {
  return selection.purpose === 'execute' && selection.pinnedDeploymentId === undefined && (selection.lookupReferences?.length ?? 0) === 0
    ? contextFitMembers(request, members) : members;
}

/** Readies a request's documents for one member; it throws `DocumentInputError` for a document it cannot. */
type DocumentPreparation = (request: CanonicalResponseRequest, signal: AbortSignal | undefined) => Promise<CanonicalResponseRequest>;

/**
 * Reserve both the request-wide and the current Group's actual provider entry.
 * Documents are prepared first, so a document that cannot be read costs no
 * native attempt and is never counted against the member's keys.
 */
function budgetedProvider(
  provider: ProviderClient,
  requestBudget: RequestAttemptBudget,
  groupBudget: RequestAttemptBudget,
  association: {
    readonly clientDialectId: string;
    readonly requestContractId: string;
  },
  upstreamModel: string,
  admittedCapability: object | undefined,
  onEntry: () => void,
  assertNamedPlan: (request: CanonicalResponseRequest) => void,
  namedObservation?: { readonly session: NamedFallbackObservationSession; readonly binding: CompiledAdapterBinding },
  prepareDocuments?: DocumentPreparation,
  pickKey?: () => () => void,
  searchReplay?: () => SearchReplay,
): ProviderClient {
  // The provider key is picked once an attempt is known to be left and before it is
  // charged, so a deployment left no key costs nothing. What the pick returns gives
  // the key up if the attempt ends before the provider is called. Core calls a
  // route again only to retry it in place on a follow-up turn: that retry is
  // part of the visit already charged, and counts only as a native call.
  let visited = false;
  const reserve = (): (() => void) | undefined => {
    if (visited) {
      if (nativeCalls(requestBudget) >= MAX_NATIVE_CALLS_PER_REQUEST) throw new CompiledGroupError('compiled request native-call ceiling exceeded');
      const abandon = pickKey?.();
      countNativeCall(requestBudget);
      return abandon;
    }
    if (budgetExhausted(requestBudget)) throw new CompiledGroupError('compiled request native-attempt ceiling exceeded');
    if (groupBudget.used >= groupBudget.maximum) throw new CompiledGroupError('compiled Group native-attempt ceiling exceeded');
    const abandon = pickKey?.();
    chargeAttempt(requestBudget, groupBudget);
    visited = true;
    onEntry();
    return abandon;
  };
  const invoke = provider.invoke;
  const streamEvents = provider.streamEvents;
  const countTokens = provider.countInputTokens;
  const analyze = provider.analyzeRequest;
  const preservationPermit = (request: CanonicalResponseRequest) => {
    if (!dispatchesAdmittedCapability(request, admittedCapability)) throw unsupportedRequestError('native request preservation capability was replaced before provider dispatch');
    if (admittedCapability === undefined) return undefined;
    if (request.model !== upstreamModel) throw unsupportedRequestError('native request preservation model was changed before provider dispatch');
    return issueNativeRequestPreservationPermit(request, association);
  };
  const revalidate = (request: CanonicalResponseRequest): void => {
    const analysis = analyze?.call(provider, request, request.fidelity ?? 'strict');
    if (analysis?.fidelity === 'unsupported') throw markCandidateLocalRefusal(new FidelityError(analysis.issues, 'request'));
  };
  return Object.freeze({
    ...provider,
    // Counting generates nothing, so it takes no native attempt from either
    // budget, but a preserved native request still needs its permit.
    ...(countTokens === undefined ? {} : {
      countInputTokens: async (...args: Parameters<NonNullable<ProviderClient['countInputTokens']>>) => {
        const [request, context] = args;
        assertNamedPlan(request);
        revalidate(request);
        const permit = preservationPermit(request);
        if (permit === undefined) return countTokens.call(provider, ...args);
        try {
          return await countTokens.call(provider, request, { ...context, nativeRequestPreservationPermit: permit });
        } finally {
          revokeNativeRequestPreservationPermit(permit);
        }
      },
    }),
    ...(invoke === undefined ? {} : {
      invoke: async (...args: Parameters<NonNullable<ProviderClient['invoke']>>) => {
        const [request, context] = args;
        assertNamedPlan(request);
        revalidate(request);
        const prepared = prepareDocuments === undefined || admittedCapability !== undefined ? request : await prepareDocuments(request, context.signal);
        const abandonKey = reserve();
        try {
          const permit = preservationPermit(request);
          let result: ModelInvocationResult;
          try {
            result = await invoke.call(provider, prepared, permit === undefined ? context : {
              ...context, nativeRequestPreservationPermit: permit,
              ...(namedObservation === undefined ? {} : { captureRaw: (raw: unknown) => namedObservation.session.capture(namedObservation.binding, provider, raw, false, context.captureRaw) }),
            });
          } finally {
            if (permit !== undefined) revokeNativeRequestPreservationPermit(permit);
          }
          const output = searchReplay === undefined ? result : await searchReplay().result(result);
          namedObservation?.session.bindResult(namedObservation.binding, output);
          return output;
        } finally {
          abandonKey?.();
        }
      },
    }),
    ...(streamEvents === undefined ? {} : {
      streamEvents: async function* (...args: Parameters<NonNullable<ProviderClient['streamEvents']>>) {
        const [request, context] = args;
        assertNamedPlan(request);
        revalidate(request);
        const prepared = prepareDocuments === undefined || admittedCapability !== undefined ? request : await prepareDocuments(request, context.signal);
        const abandonKey = reserve();
        try {
          const permit = preservationPermit(request);
          try {
            const events = streamEvents.call(provider, prepared, permit === undefined ? context : {
              ...context, nativeRequestPreservationPermit: permit,
              ...(namedObservation === undefined ? {} : { captureRawEvent: (raw: unknown) => namedObservation.session.capture(namedObservation.binding, provider, raw, true, context.captureRawEvent) }),
            });
            const output = searchReplay === undefined ? events : searchReplay().stream(events);
            if (namedObservation === undefined) return yield* output;
            for await (const event of output) {
              namedObservation?.session.bindEvent(namedObservation.binding, event);
              yield event;
            }
          } finally {
            if (permit !== undefined) revokeNativeRequestPreservationPermit(permit);
          }
        } finally {
          abandonKey?.();
        }
      },
    }),
  });
}

function inputItems(request: CanonicalResponseRequest): readonly Record<string, unknown>[] {
  return [request.input, request.instructions].flatMap((items) => Array.isArray(items)
    ? items.filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
    : []);
}

function hasReasoningState(request: CanonicalResponseRequest, matches: (state: Record<string, unknown>) => boolean): boolean {
  return inputItems(request).some((item) => item.type === 'reasoning' && Array.isArray(item.providerState) && item.providerState.some((state) => (
    state !== null && typeof state === 'object' && matches(state as Record<string, unknown>)
  )));
}

function hasSignedReasoningState(request: CanonicalResponseRequest): boolean {
  return hasReasoningState(request, (state) => (state.type === 'anthropic.thinking' || state.type === 'minimax.thinking' || state.type === 'bedrock.reasoning') && typeof state.signature === 'string');
}

function hasRedactedReasoningState(request: CanonicalResponseRequest): boolean {
  return hasReasoningState(request, (state) => (state.type === 'anthropic.redacted_thinking' || state.type === 'bedrock.redacted_reasoning') && typeof state.data === 'string');
}

function hasGoogleToolCallState(request: CanonicalResponseRequest): boolean {
  return inputItems(request).some((item) => item.type === 'function_call' && Array.isArray(item.providerState) && item.providerState.some((state) => (
    state !== null
    && typeof state === 'object'
    && (state as Record<string, unknown>).type === 'google.thought_signature'
    && typeof (state as Record<string, unknown>).signature === 'string'
  )));
}

function hasSignedToolContinuationState(request: CanonicalResponseRequest): boolean {
  // Google signs the function call itself, while Anthropic and Bedrock sign
  // the preceding reasoning block. Both are replay-sensitive only when a tool round-trip is
  // present, so bind this capability to that typed combination rather than a
  // provider/model-specific route choice.
  return hasGoogleToolCallState(request)
    || hasSignedReasoningState(request) && hasFunctionRoundtripHistory(request);
}

function hasProviderContinuationState(request: CanonicalResponseRequest): boolean {
  return inputItems(request).some((item) => item.type === 'reasoning' && (
    (typeof item.encryptedContent === 'string' && item.encryptedContent.length > 0)
    || (Array.isArray(item.providerState) && item.providerState.some((state) => (
      state !== null
      && typeof state === 'object'
      && (state as Record<string, unknown>).type === 'xai.reasoning'
    )))
  ));
}

// On a Chat target the router's plain reasoning envelope is history the codec
// replays (or refuses as a mismatched echo), not provider continuation state.
function chatProviderContinuationStatePath(request: CanonicalResponseRequest): string | undefined {
  const includeRequested = encryptedReasoningRequested(request);
  for (const field of ['input', 'instructions'] as const) {
    const items = request[field];
    if (!Array.isArray(items)) continue;
    const index = items.findIndex((item) => item.type === 'reasoning'
      && typeof item.encryptedContent === 'string'
      && item.encryptedContent.length > 0
      && chatReasoningReplay(item, includeRequested) === undefined);
    if (index >= 0) return `$.${field}[${index}].encryptedContent`;
  }
  return undefined;
}

function hasExplicitCacheBreakpoints(request: CanonicalResponseRequest): boolean {
  const promptCache = request.promptCache;
  if (promptCache !== undefined && promptCache !== null
    && (promptCache.mode !== undefined || promptCache.ttl !== undefined)) return true;
  return inputItems(request).some((item) => {
    const parts = item.type === 'message' && Array.isArray(item.content)
      ? item.content
      : item.type === 'function_call_output' && Array.isArray(item.output)
        ? item.output
        : item.type === 'custom_tool_call_output' && Array.isArray(item.output)
          ? item.output
          : [];
    return parts.some((part) => 'promptCacheBreakpoint' in part && part.promptCacheBreakpoint !== undefined);
  });
}

function assertProviderContinuationMetadata(request: CanonicalResponseRequest): void {
  for (const item of inputItems(request)) {
    if (item.type !== 'reasoning' || typeof item.encryptedContent !== 'string' || item.encryptedContent.length === 0) continue;
    if (item.providerState === undefined) continue;
    if (!Array.isArray(item.providerState) || item.providerState.length !== 1) throw unsupportedRequestError('Group request has ambiguous provider continuation metadata');
    const state = item.providerState[0];
    if (state === null || typeof state !== 'object' || (state as Record<string, unknown>).type !== 'openai.reasoning' || (state as Record<string, unknown>).encryptedContent !== item.encryptedContent) {
      throw unsupportedRequestError('Group request has incoherent provider continuation metadata');
    }
  }
}

function hasFunctionRoundtripHistory(request: CanonicalResponseRequest): boolean {
  return inputItems(request).some((item) => nativeInputTypes(item).some((type) => type === 'function_call' || type === 'function_call_output'));
}

function customRoundtripHistoryPath(request: CanonicalResponseRequest): string | undefined {
  for (const carrier of ['input', 'instructions'] as const) {
    const items = request[carrier];
    if (!Array.isArray(items)) continue;
    const index = items.findIndex((item) => nativeInputTypes(item).some((type) => type === 'custom_tool_call' || type === 'custom_tool_call_output'));
    if (index >= 0) return `$.${carrier}[${index}]`;
  }
  return undefined;
}

function hasCustomRoundtripHistory(request: CanonicalResponseRequest): boolean {
  return customRoundtripHistoryPath(request) !== undefined;
}


function declaresToolFamily(request: CanonicalResponseRequest, family: 'function' | 'custom'): boolean {
  return toolDeclarations(request).some(({ tool }) => tool.type === family);
}

// A namespace nests only direct members; a deeper namespace is refused as unnestable first.
function namespaceNestingCustomTool(request: CanonicalResponseRequest): ToolDeclaration | undefined {
  return toolDeclarations(request).find(({ tool }) => tool.type === 'namespace' && Array.isArray(tool.config['tools'])
    && tool.config['tools'].some((member) => member !== null && typeof member === 'object' && (member as { type?: unknown }).type === 'custom'));
}

function hasNamespacedCustomRoundtrip(request: CanonicalResponseRequest): boolean {
  return namespaceNestingCustomTool(request) !== undefined
    || inputItems(request).some((item) => item.type === 'additional_tools'
      || item.type === 'custom_tool_call' && typeof item.namespace === 'string');
}

function hasNamespaceRoundtrip(request: CanonicalResponseRequest): boolean {
  return requestedRegistryCapability(request, 'tools.namespace')
    || inputItems(request).some((item) => (item.type === 'function_call' || item.type === 'function_call_output') && typeof item.namespace === 'string');
}

/**
 * Whether a request enables one of Gemini's built-in tools, or replays a Part
 * one returned. Both reach Google's side of that tool, so either needs it.
 */
function requestsGeminiBuiltIn(request: CanonicalResponseRequest, tool: GeminiBuiltInTool): boolean {
  if (geminiBuiltInTools(request).has(tool)) return true;
  return [request.input, request.instructions].some((items) => Array.isArray(items)
    && items.some((item) => isGeminiServerToolItem(item) && builtInToolOfPart(item) === tool));
}

/** The first provider-executed tool declared alongside a tool_choice other than `auto`, or -1. */
function hostedToolWithForcedChoice(request: CanonicalResponseRequest): number {
  const choice = request.toolChoice;
  if (choice === undefined || choice === null || choice === 'auto') return -1;
  return request.tools?.findIndex((tool) => declaredToolFamily(tool.type)?.executor === 'provider') ?? -1;
}

function requestedToolFamily(request: CanonicalResponseRequest, family: 'function' | 'custom'): boolean {
  if (request.tools?.some((tool) => tool.type === family)) return true;
  const choice = request.toolChoice;
  if (choice === undefined || choice === null || choice === 'none' || choice === 'auto') return false;
  if (choice === 'required') {
    const declared = request.tools ?? [];
    if (family === 'custom') return declared.some((tool) => tool.type === 'custom');
    return declared.length === 0 || declared.some((tool) => tool.type === 'function');
  }
  if (choice.type === 'allowed_tools') return choice.tools.some((target) => target.type === family);
  return choice.type === family;
}

function sameProtocolTarget(group: CompiledPublicGroup, slice: CompiledGroupOperation): boolean {
  return slice.providerDialectId === group.group.clientDialectId;
}

// Items that carry tool declarations or a namespace, which only their typed
// form exposes to admission. The Responses decoders never emit them as opaque.
const OPAQUE_DECLARING_ITEM_TYPES: ReadonlySet<string> = new Set([
  'tool_search_output', 'additional_tools', 'function_call', 'function_call_output', 'custom_tool_call',
  'computer_call_output', 'custom_tool_call_output',
]);

const GEMINI_BUILT_IN_CAPABILITIES: Readonly<Record<GeminiBuiltInTool, string>> = {
  googleSearch: 'tools.web-search', urlContext: 'tools.url-context', codeExecution: 'tools.code-interpreter', googleMaps: 'tools.maps-grounding',
};

/**
 * The refusal of a Gemini built-in tool, declared or replayed, whose
 * capability the Group does not bind. It names the tool, as the caller wrote
 * it, rather than the capability.
 */
function unboundGeminiBuiltInRefusal(group: CompiledPublicGroup, request: CanonicalResponseRequest): CompiledGroupError | undefined {
  const unbound = (tool: GeminiBuiltInTool | undefined) => tool !== undefined && !group.group.capabilities.includes(GEMINI_BUILT_IN_CAPABILITIES[tool]);
  const declared = [...geminiBuiltInTools(request)].find(unbound);
  if (declared !== undefined) {
    return unsupportedToolControl(`Group request enables Gemini ${declared} without ${GEMINI_BUILT_IN_CAPABILITIES[declared]}`, '$.tools', declared);
  }
  for (const item of Array.isArray(request.input) ? request.input : []) {
    if (isGeminiServerToolItem(item) && unbound(builtInToolOfPart(item))) {
      return unsupportedToolControl(`Group request replays a Gemini ${item.nativeType} Part without its tool's capability`, '$.contents', item.nativeType);
    }
  }
  return undefined;
}

function assertRoundtripToolControls(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): void {
  assertToolFamilyReplay(request.input);
  assertToolFamilyReplay(request.instructions, '$.instructions');
  // Responses permits item-valued instructions, but no serving adapter
  // preserves hosted declarations or search actions on that carrier.
  if (Array.isArray(request.instructions)) {
    const instructions = { model: request.model, input: request.instructions };
    if (requestedRegistryCapability(instructions, 'tools.web-search') || nestedLookupSearch(instructions)) {
      throw unsupportedRequestError('Cannot carry web search in instructions', 'web-search-unsupported');
    }
  }
  const nestedSearch = nestedLookupSearch(request);
  if (nestedSearch) throw unsupportedToolControl('Cannot carry web search inside tool lookup', nestedSearch.path, nestedSearch.tool.type);
  for (const field of ['input', 'instructions'] as const) for (const [index, item] of (Array.isArray(request[field]) ? request[field] : []).entries()) {
    if (item.type !== 'opaque') continue;
    // A native message has typed content; opaque replay bypasses its admission.
    const message = typeof item.data === 'object' && item.data !== null && !Array.isArray(item.data)
      && (item.data.type === 'message' || (item.data.type === undefined && item.data.role !== undefined));
    const type = message ? 'message' : nativeInputTypes(item).find((entry) => OPAQUE_DECLARING_ITEM_TYPES.has(entry));
    if (type === undefined) continue;
    throw new CompiledGroupError(`Group request $.${field}[${index}] carries an opaque ${type} item`, {
      kind: 'UnsupportedRequest', publicReason: 'opaque-declaring-item', publicValues: [`$.${field}[${index}]`, type],
    });
  }
  const geminiBuiltIn = unboundGeminiBuiltInRefusal(group, request);
  if (geminiBuiltIn !== undefined) throw geminiBuiltIn;
  const unnestable = unnestableTool(request);
  if (unnestable !== undefined) {
    throw new CompiledGroupError(`Group request ${unnestable.path} nests a tool that only the top level can declare`, {
      kind: 'UnsupportedRequest', publicReason: 'unnestable-tool', publicValues: [unnestable.path, unnestable.type],
    });
  }
  const nativeResponses = sameProtocolTarget(group, slice) && slice.providerDialectId === 'openai.responses';
  const translated = admitsTranslatedSearch(group, slice, request, slice.fidelityAdmission);
  const unadmitted = toolDeclarations(request).find(({ tool }) => (
    !(translated && tool.type === 'web_search') && !admitsToolControl(declaredToolFamily(tool.type), 'declaration', nativeResponses)
  ));
  if (unadmitted !== undefined) throw unsupportedDeclarationError('Group request has an unadmitted tool family', 'unadmitted-tool', unadmitted);
  for (const [index, item] of (Array.isArray(request.input) ? request.input : []).entries()) {
    if (translated && item.type === 'web_search_call' && item.extensions?.['anthropic.messages'] !== undefined
      && slice.providerDialectId === 'anthropic.messages') continue;
    const type = nativeInputTypes(item).find((entry) => inputToolFamily(entry) !== undefined && !admitsToolControl(inputToolFamily(entry), 'input', nativeResponses));
    if (type !== undefined) throw unsupportedToolControl('Group request has an unadmitted input-contained tool family', `$.input[${index}]`, type);
  }
  const choice = request.toolChoice;
  if (choice !== undefined && choice !== null && typeof choice === 'object') {
    const targets = choice.type === 'allowed_tools' ? choice.tools : [choice];
    const unadmittedChoice = targets.findIndex((target) => !(translated && namedSearch(request) && target.type === 'web_search')
      && !admitsToolControl(chosenToolFamily(target.type), 'choice', nativeResponses));
    if (unadmittedChoice >= 0) {
      const path = choice.type === 'allowed_tools' ? `$.tool_choice.tools[${unadmittedChoice}]` : '$.tool_choice';
      throw unsupportedToolControl('Group request has an unadmitted tool choice family', path, targets[unadmittedChoice]!.type);
    }
  }
}

/** Whether a request asks for a capability; a few depend on the Group's provider dialect. */
type CanonicalRequestCapability = ((request: CanonicalResponseRequest, providerDialectId?: string) => boolean) & { readonly refusal?: (group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest) => GatewayError };

const CANONICAL_REQUEST_CAPABILITIES: Readonly<Record<string, CanonicalRequestCapability>> = {
  'reasoning.per-message-effort': hasCompiledAnthropicMessageEffort,
  ...Object.fromEntries(TOOL_FAMILIES.flatMap(({ capabilityId, bindingControls }) => capabilityId === undefined || bindingControls.length === 0 ? [] : [[
    capabilityId, (request: CanonicalResponseRequest) => requestedRegistryCapability(request, capabilityId),
  ]])),
  'tools.namespace': hasNamespaceRoundtrip,
  // Gemini's built-in tools: Search and code execution answer to the hosted
  // web-search and code-interpreter capabilities; URL context and Maps have their own.
  'tools.web-search': (request: CanonicalResponseRequest) => requestedRegistryCapability(request, 'tools.web-search') || requestsGeminiBuiltIn(request, 'googleSearch'),
  'tools.code-interpreter': (request: CanonicalResponseRequest) => requestedRegistryCapability(request, 'tools.code-interpreter') || requestsGeminiBuiltIn(request, 'codeExecution'),
  'tools.url-context': (request: CanonicalResponseRequest) => requestsGeminiBuiltIn(request, 'urlContext'),
  'tools.maps-grounding': (request: CanonicalResponseRequest) => requestsGeminiBuiltIn(request, 'googleMaps'),
  'tools.hosted-tool-choice': (request: CanonicalResponseRequest) => hostedToolWithForcedChoice(request) >= 0,
  'conversation.history': (request: CanonicalResponseRequest) => (
    Array.isArray(request.input)
    || request.previousResponseId !== undefined && request.previousResponseId !== null
    || request.conversation !== undefined && request.conversation !== null
  ),
  'conversation.explicit-cache-breakpoints': hasExplicitCacheBreakpoints,
  // Retention controls keep their refusal precedence on image-bearing requests.
  'input.image': Object.assign((request: CanonicalResponseRequest) => requestsImageInput(request), { refusal: inputModalityRefusal('input.image') }),
  'input.file': Object.assign((request: CanonicalResponseRequest, providerDialectId?: string) => requestsFileInput(request, providerDialectId), { refusal: inputModalityRefusal('input.file') }),
  'input.audio': Object.assign((request: CanonicalResponseRequest) => requestsMediaInput(request, 'audio'), { refusal: inputModalityRefusal('input.audio') }),
  'input.video': Object.assign((request: CanonicalResponseRequest) => requestsMediaInput(request, 'video'), { refusal: inputModalityRefusal('input.video') }),
  'streaming.lifecycle': (request: CanonicalResponseRequest) => request.stream === true,
  'tools.function-roundtrip': (request: CanonicalResponseRequest) => (
    requestedToolFamily(request, 'function')
    || declaresToolFamily(request, 'function')
    || request.parallelToolCalls === true
    || request.maxToolCalls !== undefined && request.maxToolCalls !== null
    || hasFunctionRoundtripHistory(request)
    || continuationLookupReferences(request).length > 0
  ),
  'tools.custom-roundtrip': (request: CanonicalResponseRequest) => (
    requestedToolFamily(request, 'custom')
    || declaresToolFamily(request, 'custom')
    || hasCustomRoundtripHistory(request)
  ),
  'tools.namespaced-custom-roundtrip': hasNamespacedCustomRoundtrip,
  // An empty reasoning object states no control (Codex sends one when its
  // summary is off). Display alone is likewise not a behavior parameter:
  // the target projection owns its reviewed omission, including when member
  // admission rechecks the prepared request after mode has been dropped.
  'reasoning.control': (request: CanonicalResponseRequest) => request.reasoning !== undefined && request.reasoning !== null
    && Object.entries(request.reasoning).some(([key, value]) => key !== 'display' && value !== undefined),
  'reasoning.include-thoughts': (request: CanonicalResponseRequest) => request.reasoning?.includeThoughts !== undefined,
  // These are typed-item replay obligations, not synthetic caller controls.
  // The selected native projection/codec validates its exact state family.
  'reasoning.signed-state': hasSignedReasoningState,
  'reasoning.redacted-state': hasRedactedReasoningState,
  'continuation.signed-tool-state': hasSignedToolContinuationState,
  'continuation.provider-state': hasProviderContinuationState,
} as const;

/** Requested capabilities with a stable refusal; a member lacking one is excluded before admission. */
function refusingRequestCapabilities(request: CanonicalResponseRequest, providerDialectId: string): readonly (readonly [string, NonNullable<CanonicalRequestCapability['refusal']>])[] {
  return Object.entries(CANONICAL_REQUEST_CAPABILITIES).flatMap(([capabilityId, capability]) => (
    capability.refusal !== undefined && capability(request, providerDialectId) ? [[capabilityId, capability.refusal] as const] : []
  ));
}

/**
 * Stable per-capability refusal when no member can admit the complete
 * request: that of the first requested kind the Group does not bind.
 */
/**
 * Stop sequences a provider-managed fallback cannot keep. The provider applies
 * the stop to whichever model serves, and a model whose host matches a stop in
 * its reasoning ends the answer there; the Router cannot cut instead, because
 * a delegated reply is published as the provider sent it.
 */
function fallbackStopRefusal(): FidelityError {
  return new FidelityError([{ path: '$.stop', feature: 'stop sequences with provider-managed fallback', fidelity: 'unsupported',
    reason: 'a model the fallback chain can serve ends its answer at a stop sequence found in its reasoning, and the Router cannot cut a reply the provider delegates' }], 'request');
}

function requestCapabilityRefusal(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): GatewayError | undefined {
  const requested = refusingRequestCapabilities(request, slice.providerDialectId);
  const [, refusal] = requested.find(([capabilityId]) => !group.group.capabilities.includes(capabilityId)) ?? requested[0] ?? [];
  return refusal?.(group, slice, request);
}

const CANONICAL_PARAMETER_EXTRACTORS: Readonly<Record<string, (request: CanonicalResponseRequest) => unknown>> = Object.freeze({
  'reasoning.mode': (request) => request.reasoning?.mode,
  'reasoning.effort': (request) => request.reasoning?.effort,
  'reasoning.summary': (request) => request.reasoning?.summary,
  'reasoning.context': (request) => request.reasoning?.context,
  'reasoning.thinking-budget-tokens': (request) => request.reasoning?.budgetTokens,
  'reasoning.include-thoughts': (request) => request.reasoning?.includeThoughts,
});

// The canonical location each behavior parameter is read from. A reviewed
// degradation names the same path, which is how a Group that binds no domain
// for a control can still admit the request and report the control dropped.
const CANONICAL_PARAMETER_PATHS: Readonly<Record<string, string>> = Object.freeze({
  'reasoning.mode': '$.reasoning.mode',
  'reasoning.effort': '$.reasoning.effort',
  'reasoning.summary': '$.reasoning.summary',
  'reasoning.context': '$.reasoning.context',
  'reasoning.thinking-budget-tokens': '$.reasoning.budgetTokens',
  'reasoning.include-thoughts': '$.reasoning.includeThoughts',
});

// Some reviewed parameters are code-owned policy or typed-state witnesses.
// They are deliberately not decoded from an arbitrary public request field;
// kinds are witnessed by canonical items and their native codec invariant.
const CACHED_WEB_SEARCH = 'tools.cached-web-search';
const CODE_OWNED_BEHAVIOR_CAPABILITIES = new Set<string>([CHAT_REASONING_OUTPUT.capabilityId, PROVIDER_MANAGED_NAMED_FALLBACK, PROVIDER_MANAGED_DEFAULT_FALLBACK, CACHED_WEB_SEARCH, ...CHAT_CONTROL_REQUIREMENTS.map((control) => control.capabilityId)]);

const CODE_OWNED_BEHAVIOR_PARAMETERS = new Set([
  ...CHAT_REASONING_OUTPUT.parameterRequirements.map((parameter) => parameter.parameterId),
  ...SHARED_FALLBACK_TARGET_PARAMETERS,
  'control.honoring',
  'continuation.signed-state-kind',
  'continuation.provider-state-kind',
  'prompt-cache.mode',
  'prompt-cache.ttl',
  'prompt-cache.breakpoint-placement',
  'prompt-cache.breakpoint-count',
]);

const CODE_OWNED_ENUM_VALIDATORS: Readonly<Record<string, (values: readonly unknown[]) => boolean>> = {
  'continuation.signed-state-kind': (values) => values.length > 0 && values.every((value) => value === 'thinking-signature' || value === 'thought-signature'),
  'continuation.provider-state-kind': (values) => values.length > 0 && values.every((value) => value === 'encrypted-reasoning'),
  'prompt-cache.mode': (values) => exactCodeOwnedValues(values, ['explicit']),
  'prompt-cache.ttl': (values) => exactCodeOwnedValues(values, ['30m']),
  'prompt-cache.breakpoint-placement': (values) => exactCodeOwnedValues(values, ['message.input_text', 'message.input_image', 'function_call_output.input_text']),
};

function exactCodeOwnedValues(values: readonly unknown[], expected: readonly string[]) {
  return values.length === expected.length && expected.every((value) => values.includes(value));
}

function codeOwnedEnumAllowed(parameterId: string, values: readonly unknown[]) {
  if (CHAT_REASONING_OUTPUT.parameterRequirements.some((entry) => entry.parameterId === parameterId)) {
    return observationEnumAllowed(parameterId, values);
  }
  if (parameterId === 'control.honoring') return controlHonoringEnumAllowed(values);
  if (SHARED_FALLBACK_TARGET_PARAMETERS.includes(parameterId)) return values.length > 0
    && values.every((value) => typeof value === 'string') && new Set(values).size === values.length;
  return CODE_OWNED_ENUM_VALIDATORS[parameterId]?.(values) === true;
}

function observationEnumAllowed(parameterId: string, values: readonly unknown[]) {
  const allowed: readonly unknown[] = parameterId === 'observation.witness-effort'
    ? ReasoningEffortSchema.options : CHAT_REASONING_OUTPUT_STATES;
  return values.length > 0 && new Set(values).size === values.length && values.every((value) => allowed.includes(value));
}

function controlHonoringEnumAllowed(values: readonly unknown[]) {
  return values.length > 0 && values.length <= 2 && new Set(values).size === values.length
    && values.every((value) => value === 'EXACT' || value === 'LOSS_REQUIRED');
}

function assertCodeOwnedParameter(parameter: { readonly parameterId: string }, domain: ParameterDomainDefinition): void {
  if (parameter.parameterId === 'prompt-cache.breakpoint-count') {
    if (
      domain.domain.kind === 'integer-range'
      && domain.domain.minimum === 1
      && domain.domain.maximum === 4
      && domain.domain.step === 1
    ) return;
    throw new CompiledGroupError(`code-owned behavior parameter ${parameter.parameterId} has an untrusted witness domain`);
  }
  if (domain.domain.kind !== 'enum') throw new CompiledGroupError(`code-owned behavior parameter ${parameter.parameterId} requires an enum domain`);
  if (codeOwnedEnumAllowed(parameter.parameterId, domain.domain.values)) return;
  throw new CompiledGroupError(`code-owned behavior parameter ${parameter.parameterId} has an untrusted witness domain`);
}

function assertClosedBehaviorDefinition(
  definition: BehaviorContractDefinition | undefined,
  trustedDefinition: BehaviorContractDefinition | undefined,
  group: CompiledDeploymentGroup,
): asserts definition is BehaviorContractDefinition {
  assertChatOutputDefinition(definition);
  if (
    definition === undefined || trustedDefinition === undefined || !sameJson(definition, trustedDefinition)
    || definition.semanticOperationId !== singleWireOperation(group).operationId
    || (!Object.hasOwn(CANONICAL_REQUEST_CAPABILITIES, definition.capabilityId)
      && definition.capabilityId !== 'reasoning.include-thoughts'
      && !CODE_OWNED_BEHAVIOR_CAPABILITIES.has(definition.capabilityId))
  ) throw new CompiledGroupError(`Group ${group.groupId} selects behavior without a closed Engine admission rule`);
}

function assertChatOutputDefinition(definition: BehaviorContractDefinition | undefined) {
  if (definition?.capabilityId === CHAT_REASONING_OUTPUT.capabilityId && !sameJson(definition, CHAT_REASONING_OUTPUT)) {
    throw new CompiledGroupError('Chat output observation requires its code-owned response contract');
  }
}

function assertFallbackTargetCapability(parameterId: string, capabilityId: string) {
  if (SHARED_FALLBACK_TARGET_PARAMETERS.includes(parameterId) && capabilityId !== PROVIDER_MANAGED_NAMED_FALLBACK) {
    throw new CompiledGroupError('fallback target parameter requires its code-owned named capability');
  }
}

function assertClosedBehaviorParameter(
  parameter: BehaviorContractBinding['parameterBindings'][number],
  definition: BehaviorContractDefinition,
  requirements: ReadonlySet<string>,
  domain: ParameterDomainDefinition | undefined,
  trustedDomain: ParameterDomainDefinition | undefined,
  group: CompiledDeploymentGroup,
) {
  assertFallbackTargetCapability(parameter.parameterId, definition.capabilityId);
  if (
    !requirements.has(parameter.parameterId)
    || (!Object.hasOwn(CANONICAL_PARAMETER_EXTRACTORS, parameter.parameterId) && !CODE_OWNED_BEHAVIOR_PARAMETERS.has(parameter.parameterId))
    || domain === undefined || trustedDomain === undefined || !sameJson(domain, trustedDomain) || domain.parameterId !== parameter.parameterId
  ) throw new CompiledGroupError(`Group ${group.groupId} selects an invalid behavior parameter binding`);
  if (CODE_OWNED_BEHAVIOR_PARAMETERS.has(parameter.parameterId)) assertCodeOwnedParameter(parameter, domain);
}

function assertClosedBehaviorBindings(
  compiled: CompiledProviderConfiguration,
  group: CompiledDeploymentGroup,
  behaviors: TrustedBehaviorRegistry,
): void {
  const definitions = new Map(compiled.behaviorContractDefinitions.map((definition) => [definition.behaviorContractId, definition]));
  const domains = new Map(compiled.parameterDomainDefinitions.map((domain) => [domain.parameterDomainId, domain]));
  const selectedBehaviorContracts = new Set(singleWireOperation(group).effectiveBehaviorBindings.map((binding) => binding.behaviorContractId));
  for (const binding of singleWireOperation(group).effectiveBehaviorBindings) {
    const definition = definitions.get(binding.behaviorContractId);
    const trustedDefinition = behaviors.getBehaviorContract(binding.behaviorContractId);
    assertClosedBehaviorDefinition(definition, trustedDefinition, group);
    const requirements = new Set(definition.parameterRequirements.map((parameter) => parameter.parameterId));
    const selectedParameters = new Set(binding.parameterBindings.map((parameter) => parameter.parameterId));
    if (definition.requiredBehaviorContractIds.some((behaviorContractId) => !selectedBehaviorContracts.has(behaviorContractId))) {
      throw new CompiledGroupError(`Group ${group.groupId} omits a required behavior contract`);
    }
    if (definition.parameterRequirements.some((parameter) => parameter.required && !selectedParameters.has(parameter.parameterId))) {
      throw new CompiledGroupError(`Group ${group.groupId} omits a required behavior parameter binding`);
    }
    for (const parameter of binding.parameterBindings) {
      assertClosedBehaviorParameter(parameter, definition, requirements, domains.get(parameter.parameterDomainId), behaviors.getParameterDomain(parameter.parameterDomainId), group);
    }
  }
}

function requestedParameter(request: CanonicalResponseRequest, parameterId: string): unknown {
  const extractor = CANONICAL_PARAMETER_EXTRACTORS[parameterId];
  if (extractor === undefined) throw new CompiledGroupError(`parameter ${parameterId} has no closed Engine extractor`);
  return extractor(request);
}

function requestedBehaviorParameters(
  request: CanonicalResponseRequest,
  capabilityId: string,
): readonly (readonly [string, unknown])[] {
  if (capabilityId === 'reasoning.include-thoughts') {
    const value = request.reasoning?.includeThoughts;
    return value === undefined ? [] : [['reasoning.include-thoughts', value]];
  }
  if (capabilityId !== 'reasoning.control') return [];
  const reasoning = request.reasoning;
  if (reasoning === undefined || reasoning === null) return [];
  // The display policy has no selected behavior parameter/domain: it asks
  // for less thought output than the target would return anyway, so the
  // target's reviewed degradation decides.

  // Manual thinking with its explicit budget predates the mode parameter
  // binding. Keep that reviewed shape stable: its budget domain is the
  // authority. Every other explicit mode is a separately admitted parameter.
  // In particular this makes adaptive mode fail closed unless the selected
  // route binds both a trusted mode domain and its own compatible controls.
  const legacyManualMode = reasoning.mode === 'manual'
    && reasoning.budgetTokens !== undefined
    && reasoning.budgetTokens !== null;
  return Object.entries(CANONICAL_PARAMETER_EXTRACTORS)
    .map(([parameterId, extractor]) => [parameterId, extractor(request)] as const)
    .filter(([parameterId]) => parameterId !== 'reasoning.mode' || !legacyManualMode)
    .filter(([parameterId]) => parameterId !== 'reasoning.include-thoughts')
    .filter(([, value]) => value !== undefined && value !== null);
}

const CANONICAL_PARAMETER_REMOVERS: Readonly<Record<string, (reasoning: Record<string, unknown>) => void>> = Object.freeze({
  'reasoning.mode': (reasoning) => { delete reasoning.mode; },
  'reasoning.effort': (reasoning) => { delete reasoning.effort; },
  'reasoning.summary': (reasoning) => { delete reasoning.summary; },
  'reasoning.context': (reasoning) => { delete reasoning.context; },
  'reasoning.thinking-budget-tokens': (reasoning) => { delete reasoning.budgetTokens; },
  'reasoning.include-thoughts': (reasoning) => { delete reasoning.includeThoughts; },
});

type CompiledDegradationDecision = CompiledGroupOperation['fidelityAdmission']['degradationDecisions'][number];

// A reviewed decision at a parameter's path either drops the control, leaving
// the target its own default, or approximates a control the Group admits.
// Neither stands in for the other.
function parameterDecision(
  slice: CompiledGroupOperation,
  parameterId: string,
  kind: 'drop' | 'approximate',
  admission: FidelityAdmission = slice.fidelityAdmission,
): CompiledDegradationDecision | undefined {
  const path = CANONICAL_PARAMETER_PATHS[parameterId];
  if (path === undefined) return undefined;
  return admission.degradationDecisions.find((decision) => (
    decision.when.canonicalPath === path && (decision.action === 'approximate') === (kind === 'approximate')
  ));
}

// The Group, not the target profile, owns this drop: the control is
// unrepresentable here because the client dialect selected no authority for it.
function dropUnboundControls(
  slice: CompiledGroupOperation,
  request: CanonicalResponseRequest,
  dropped: readonly string[],
): { readonly request: CanonicalResponseRequest; readonly degradations: readonly FidelityDegradation[] } {
  if (dropped.length === 0 || request.reasoning === undefined) return { request, degradations: [] };
  const reasoning: Record<string, unknown> = { ...request.reasoning };
  const degradations: FidelityDegradation[] = [];
  for (const parameterId of dropped) {
    const path = CANONICAL_PARAMETER_PATHS[parameterId];
    const decision = parameterDecision(slice, parameterId, 'drop');
    if (decision === undefined || path === undefined) continue;
    CANONICAL_PARAMETER_REMOVERS[parameterId]?.(reasoning);
    // Manual mode only says the budget is the control, so it leaves with it.
    const manualMode = parameterId === 'reasoning.thinking-budget-tokens' && reasoning.mode === 'manual';
    if (manualMode) delete reasoning.mode;
    degradations.push({
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path,
      ...(manualMode ? { relatedPaths: [CANONICAL_PARAMETER_PATHS['reasoning.mode']!] } : {}),
      feature: `unbound reasoning control ${parameterId}`,
      action: decision.action,
      source: parameterId,
      target: 'provider_default',
      reason: 'This Group selects no reviewed authority for the control, so the target decides for itself.',
    });
  }
  const { reasoning: _reasoning, ...withoutReasoning } = request;
  const remaining: CanonicalResponseRequest = Object.keys(reasoning).length === 0
    ? withoutReasoning
    : { ...withoutReasoning, reasoning: reasoning as NonNullable<CanonicalResponseRequest['reasoning']> };
  return { request: remaining, degradations };
}

// A manual budget that reaches a Google target is Gemini's thinkingBudget
// itself. Its mode only says the budget is the control, and Gemini has no
// carrier for it, so it is left behind rather than refused.
function withoutManualMode(slice: CompiledGroupOperation, request: CanonicalResponseRequest): CanonicalResponseRequest {
  const reasoning = request.reasoning;
  if (
    slice.providerDialectId !== 'google.generate-content'
    || reasoning?.mode !== 'manual'
    || reasoning.budgetTokens === undefined
    || reasoning.budgetTokens === null
  ) return request;
  const { mode: _mode, ...budget } = reasoning;
  return { ...request, reasoning: budget };
}

// A Chat or Messages client cannot name a stored response, and neither API
// stores by default, so a translated Responses call keeps nothing upstream.
function translatedStateless(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): CanonicalResponseRequest {
  if (slice.providerDialectId !== 'openai.responses' || group.group.projectionContract.clientDialectId === 'openai.responses') return request;
  return { ...request, store: false };
}

// On Google's replay contract a custody history the caller rewrote (for
// example by compacting it) goes on unrestored and unpinned. Its calls then
// reach the codec's loss point: strict refuses them, naming the call, and
// best effort sends Gemini's documented placeholder.
function lossPointReplay(group: CompiledPublicGroup): boolean {
  return singleWireOperation(group.group).replayContractId === 'google.generate-content.replay.v1';
}

interface RequestBehaviorAdmission {
  /** Controls the Group admits only by dropping them. */
  readonly dropped: readonly string[];
  /** Controls the Group admits only approximately, already cleared for best effort. */
  readonly approximated: readonly FidelityDegradation[];
  /** A tool request's reasoning effort the Group states as `none`, cleared for best effort. */
  readonly effortPinned?: FidelityDegradation;
  /** A thinking budget the member sends as its nearest named level, cleared for best effort. */
  readonly budgetLeveled?: { readonly effort: ReasoningEffort; readonly loss: FidelityDegradation };
  /** A seed the member's native operation has no field for, left out of the request, cleared for best effort. */
  readonly seedOmitted?: FidelityDegradation;
}

/**
 * The reviewed degradation a member carries when its upstream takes tools only
 * with reasoning effort `none`. It, not the member's effort domain, decides
 * whether a tool request's effort is pinned.
 */
export const TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID = 'pin-reasoning-effort-none-with-tools';

/**
 * The reviewed degradation a member carries when its upstream refuses a
 * required or named tool choice while it reasons. Best effort states effort
 * `none` for such a request; strict leaves the member out.
 */
export const FORCED_TOOL_CHOICE_REQUIRES_EFFORT_NONE_DEGRADATION_ID = 'pin-reasoning-effort-none-with-forced-tool-choice';

/**
 * The reviewed degradation a member carries when it takes named thinking
 * levels but no token budget. With the route's budget for each level, best
 * effort sends a requested budget as the nearest level; strict leaves the
 * member out.
 */
export const THINKING_BUDGET_AS_LEVEL_DEGRADATION_ID = 'approximate-thinking-budget-as-level';

/** The seed omission a native operation with no seed carries, whatever its degradation id. */
function seedDecision(decision: CompiledDegradationDecision): boolean {
  return decision.when.semanticFeatureId === 'operational.seed' && decision.when.canonicalPath === '$.seed' && decision.action === 'omit';
}

/** The request as sent once its seed is left out. */
function withoutSeed(request: CanonicalResponseRequest): CanonicalResponseRequest {
  const { seed: _seed, ...rest } = request;
  return rest;
}

/** A required tool choice, or one naming a tool. */
function forcedToolChoice(request: CanonicalResponseRequest): boolean {
  const choice = request.toolChoice;
  return choice === 'required' || (typeof choice === 'object' && choice !== null && (choice.type === 'function' || choice.type === 'custom'));
}

function carriesDecision(operation: { readonly fidelityAdmission: FidelityAdmission } | undefined, degradationId: string): boolean {
  return operation?.fidelityAdmission.degradationDecisions.some((decision) => decision.degradationId === degradationId) === true;
}

/**
 * The level whose budget is nearest the requested one. A tie goes to the lower
 * level, because a budget is a ceiling on thinking.
 */
export function nearestThinkingLevel(levels: readonly { readonly effort: ReasoningEffort; readonly budgetTokens: number }[], budget: number): ReasoningEffort {
  let nearest = levels[0]!;
  for (const level of levels.slice(1)) {
    if (Math.abs(level.budgetTokens - budget) < Math.abs(nearest.budgetTokens - budget)) nearest = level;
  }
  return nearest.effort;
}

/** Whether these bindings take a thinking budget at all. */
function bindsThinkingBudget(bindings: readonly BehaviorContractBinding[]): boolean {
  return bindings.some((binding) => binding.parameterBindings.some((parameter) => parameter.parameterId === 'reasoning.thinking-budget-tokens'));
}

/** The request as sent once a budget becomes a level: manual mode leaves with the budget. */
function withBudgetAsLevel(request: CanonicalResponseRequest, effort: ReasoningEffort): CanonicalResponseRequest {
  const { budgetTokens: _budget, mode, ...rest } = request.reasoning ?? {};
  return { ...request, reasoning: { ...rest, ...(mode === undefined || mode === 'manual' ? {} : { mode }), effort } };
}

function hasReasoningControl(request: CanonicalResponseRequest): boolean {
  return request.reasoning?.effort != null || request.reasoning?.mode != null || request.reasoning?.budgetTokens != null
    || request.providerOptions?.anthropic?.outputConfig?.['effort'] !== undefined;
}

/**
 * Apply an omitted effort when the Group requires an explicit default
 * or the member has a different known default. Client controls win.
 */
export function compiledGroupDefaultEffortRequest(
  group: Pick<CompiledPublicGroup['group'], 'defaultReasoningEffort' | 'alwaysSendDefaultReasoningEffort'>,
  memberOperation: Pick<CompiledDeployment['operations'][number], 'hostDefaultReasoningEffort'> | undefined,
  request: CanonicalResponseRequest,
): CanonicalResponseRequest {
  const effort = group.defaultReasoningEffort;
  const hostDefault = memberOperation?.hostDefaultReasoningEffort;
  if (effort === undefined || hasReasoningControl(request)) return request;
  if (!group.alwaysSendDefaultReasoningEffort && (hostDefault === undefined || effort === hostDefault)) return request;
  return { ...request, reasoning: { ...request.reasoning, effort } };
}

// A member's preserved request rebound to state its Group's default effort,
// by the capability it was admitted with: the one change made after admission.
const DEFAULT_EFFORT_REBINDS = new WeakMap<object, object>();

function dispatchesAdmittedCapability(request: CanonicalResponseRequest, admitted: object | undefined): boolean {
  const capability = nativeRequestPreservationCapability(request);
  return capability === admitted || (capability !== undefined && admitted !== undefined && DEFAULT_EFFORT_REBINDS.get(capability) === admitted);
}

function withMemberDefaultEffort(group: CompiledPublicGroup, slice: CompiledGroupOperation, member: CompiledGroupMember, request: CanonicalResponseRequest): CanonicalResponseRequest {
  // Native mode/budget controls, even after a reviewed drop, are not genuine client omission.
  if (REASONING_CONTROL_ORIGIN.get(request) === 'client') return request;
  const defaulted = compiledGroupDefaultEffortRequest(group.group,
    member.binding.deployment.operations.find((operation) => operation.operationId === slice.operationId), request);
  if (defaulted === request) return request;
  // A replayed native body states the default the way its caller could have,
  // in its own output effort, so the effort judged is the effort sent.
  const capability = sameProtocolTarget(group, slice) ? nativeRequestPreservationCapability(request) : undefined;
  const stated = capability === undefined ? defaulted : withCompiledAnthropicDefaultEffort(request, defaulted.reasoning!.effort!);
  if (capability !== undefined) DEFAULT_EFFORT_REBINDS.set(nativeRequestPreservationCapability(stated)!, capability);
  const prepared = carryRequestAdmission(request, stated);
  REASONING_CONTROL_ORIGIN.set(prepared, 'group-default');
  return prepared;
}

// Maps a request given its Group's default summary to the request admission judged.
const DEFAULT_SUMMARY_BASE = new WeakMap<CanonicalResponseRequest, CanonicalResponseRequest>();

/** The Group's default summary on a member that admits it, outside the Group's own ceiling. */
function withMemberDefaultSummary(
  group: CompiledPublicGroup,
  approved: ApprovedCompiledGroup,
  operation: CompiledDeployment['operations'][number],
  request: CanonicalResponseRequest,
): CanonicalResponseRequest {
  const summary = group.group.defaultReasoningSummary;
  // A preserved native body is forwarded as the caller sent it.
  if (summary === undefined || request.reasoning?.summary !== undefined || nativeRequestPreservationCapability(request) !== undefined) return request;
  if (!admitsDefaultReasoningSummary(operation.effectiveBehaviorBindings, summary, (id) => approved.parameterDomains.get(id)?.domain)) return request;
  const summarized = carryRequestAdmission(request, { ...request, reasoning: { ...request.reasoning, summary } });
  DEFAULT_SUMMARY_BASE.set(summarized, request);
  return summarized;
}

function exercisedBehaviorBindings(selected: readonly BehaviorContractBinding[], stated: readonly string[]): readonly BehaviorContractBinding[] {
  const exercised = selected.filter((binding) => binding.parameterBindings.some((parameter) => stated.includes(parameter.parameterId)));
  return exercised.length > 0 ? exercised : selected;
}

function closedWebSearch(tool: ToolDefinition): boolean {
  return (tool.extensions?.['openai.responses'] as Record<string, unknown> | undefined)?.['external_web_access'] === false;
}

// Native Responses can have the narrower authority to search a cache and
// replay web_search_call items. Check every declaration, including those in
// history, against the same member. A full search binding always takes precedence.
function requestBindings(
  capabilityId: string,
  request: CanonicalResponseRequest,
  nativeResponses: boolean,
  bindings: readonly BehaviorContractBinding[],
  contracts: ReadonlyMap<string, BehaviorContractDefinition>,
): { selected: readonly BehaviorContractBinding[]; refusedSearchPath?: string } {
  const matching = (id: string) => bindings.filter((binding) => contracts.get(binding.behaviorContractId)?.capabilityId === id);
  const selected = matching(capabilityId);
  if (selected.length > 0 || capabilityId !== 'tools.web-search' || !nativeResponses || requestsGeminiBuiltIn(request, 'googleSearch')) return { selected };
  const cached = matching(CACHED_WEB_SEARCH);
  if (cached.length === 0) return { selected };
  const unsupported = toolDeclarations(request).find(({ tool }) => declaredToolFamily(tool.type)?.capabilityId === capabilityId
    && (tool.type !== 'web_search' || !closedWebSearch(tool)));
  if (unsupported !== undefined) return { selected, refusedSearchPath: unsupported.path };
  if (request.toolChoice != null && request.toolChoice !== 'auto') return { selected, refusedSearchPath: '$.tool_choice' };
  return { selected: cached };
}

/** The exact identities request admission exercises, including implicit effort pinning. */
export function compiledRequestBehaviorBindings(
  request: CanonicalResponseRequest,
  operation: CompiledDeployment['operations'][number],
  contracts: ReadonlyMap<string, BehaviorContractDefinition>,
): readonly BehaviorContractBinding[] {
  const tools = CANONICAL_REQUEST_CAPABILITIES['tools.function-roundtrip']!(request)
    || CANONICAL_REQUEST_CAPABILITIES['tools.custom-roundtrip']!(request);
  const pinned = tools && carriesDecision(operation, TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID)
    || forcedToolChoice(request) && carriesDecision(operation, FORCED_TOOL_CHOICE_REQUIRES_EFFORT_NONE_DEGRADATION_ID);
  const budget = request.reasoning?.budgetTokens;
  const levelled = !pinned && operation.thinkingBudgetLevels !== undefined && typeof budget === 'number' && request.reasoning?.effort == null
    && carriesDecision(operation, THINKING_BUDGET_AS_LEVEL_DEGRADATION_ID) && !bindsThinkingBudget(operation.effectiveBehaviorBindings);
  const effective = pinned ? { ...request, reasoning: { ...request.reasoning, effort: 'none' as const } }
    : levelled ? withBudgetAsLevel(request, nearestThinkingLevel(operation.thinkingBudgetLevels!, budget)) : request;
  const controls = CHAT_CONTROL_REQUIREMENTS.filter((control) => control.requested(effective));
  const capabilities = new Set(Object.entries(CANONICAL_REQUEST_CAPABILITIES)
    .filter(([, requested]) => requested(effective, operation.providerDialectId)).map(([id]) => id));
  controls.forEach((control) => capabilities.add(control.capabilityId));
  return [...capabilities].flatMap((capabilityId) => {
    const { selected } = requestBindings(capabilityId, effective, operation.providerDialectId === 'openai.responses', operation.effectiveBehaviorBindings, contracts);
    const stated = controls.some((control) => control.capabilityId === capabilityId)
      ? ['control.honoring'] : requestedBehaviorParameters(effective, capabilityId).map(([id]) => id);
    return exercisedBehaviorBindings(selected, stated);
  });
}

/**
 * Request-side dependency selection for offline member proofs. Unknown and
 * response-side losses remain dependencies: absence from a request is not
 * evidence that a response handler cannot use them.
 */
export function compiledRequestDecisionRelevant(
  request: CanonicalResponseRequest,
  decision: CompiledDegradationDecision,
  operation: CompiledDeployment['operations'][number],
  projection?: Pick<CompiledDeployment['operations'][number], 'fidelityAdmission' | 'reviewedDegradationApprovals'>,
): boolean {
  const tools = CANONICAL_REQUEST_CAPABILITIES['tools.function-roundtrip']!(request)
    || CANONICAL_REQUEST_CAPABILITIES['tools.custom-roundtrip']!(request);
  // This trigger is read from the member before consulting projected losses.
  if (decision.degradationId === TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID) return tools;
  if (decision.degradationId === FORCED_TOOL_CHOICE_REQUIRES_EFFORT_NONE_DEGRADATION_ID) return forcedToolChoice(request);
  if (seedDecision(decision)) return request.seed != null;
  if (projection && ![...projection.fidelityAdmission.degradationDecisions, ...projection.reviewedDegradationApprovals ?? []].some((entry) => sameJson(entry, decision))) return false;
  // The custom-tool projection reshapes only a declared custom tool or custom-tool history.
  if (decision.when.semanticFeatureId === 'operational.custom-tool') return CANONICAL_REQUEST_CAPABILITIES['tools.custom-roundtrip']!(request);
  const control = CHAT_CONTROL_REQUIREMENTS.find((entry) => entry.semanticFeatureId === decision.when.semanticFeatureId);
  if (control) return control.requested(request);
  const parameter = Object.entries(CANONICAL_PARAMETER_PATHS).find(([, path]) => path === decision.when.canonicalPath)?.[0];
  if (parameter && Object.hasOwn(CANONICAL_PARAMETER_EXTRACTORS, parameter)) {
    const pinned = tools && carriesDecision(operation, TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID)
      || forcedToolChoice(request) && carriesDecision(operation, FORCED_TOOL_CHOICE_REQUIRES_EFFORT_NONE_DEGRADATION_ID);
    return requestedParameter(request, parameter) != null || parameter === 'reasoning.effort' && pinned;
  }
  return true;
}

/** The parts of a request refusal raised for more than one setting. */
export type CompiledCombinedRefusal = {
  /** The refusal of the settings admission judged first, as it was raised. */
  readonly first: FidelityError;
  /** The refusal the rest of the request met once those settings were left out. */
  readonly rest: unknown;
};

/**
 * A request refusal raised for more than one setting, whose issues name every
 * refused path, keyed to the refusals it joins.
 */
const ALSO_REFUSED = new WeakMap<object, CompiledCombinedRefusal>();

/**
 * The refusals a combined request refusal joins, so a caller hears what to
 * change for each setting in one answer.
 */
export function alsoRefused(error: unknown): CompiledCombinedRefusal | undefined {
  return typeof error === 'object' && error !== null ? ALSO_REFUSED.get(error) : undefined;
}

/** The request without the classified controls a refusal names, so admission can judge the rest of it. */
const REFUSED_CONTROLS = new WeakMap<object, readonly string[]>();

function withoutRefusedControls(request: CanonicalResponseRequest, paths: readonly string[]): CanonicalResponseRequest {
  const { parallelToolCalls, toolChoice, text, ...rest } = request;
  return carryRequestAdmission(request, {
    ...rest,
    ...(paths.includes('$.parallelToolCalls') || parallelToolCalls === undefined ? {} : { parallelToolCalls }),
    ...(paths.includes('$.toolChoice') || toolChoice === undefined ? {} : { toolChoice }),
    ...(text === undefined ? {} : text !== null && paths.includes('$.text.format.type') ? (({ format: _format, ...kept }) => ({ text: kept }))(text) : { text }),
  });
}

/**
 * Generic, closed request-to-behavior admission. It deliberately recognizes
 * canonical capabilities and parameters, never provider IDs or data-authored
 * transforms. New public behavior needs an explicit Engine admission rule.
 *
 * A refusal of controls the member cannot honour (such as
 * `parallel_tool_calls: false`) does not stop at those controls: the rest of
 * the request is judged without them, and a further refusal is reported in
 * the same error, so following one refusal's advice never meets another.
 */
function assertRequestBehavior(
  group: CompiledPublicGroup,
  slice: CompiledGroupOperation,
  approved: ApprovedCompiledGroup,
  member: CompiledGroupMember,
  incoming: CanonicalResponseRequest,
  effectiveBindings: readonly BehaviorContractBinding[] = slice.effectiveBehaviorBindings,
): RequestBehaviorAdmission {
  try {
    return admitRequestBehavior(group, slice, approved, member, incoming, effectiveBindings);
  } catch (error) {
    const paths = typeof error === 'object' && error !== null ? REFUSED_CONTROLS.get(error) : undefined;
    if (paths === undefined || !(error instanceof FidelityError)) throw error;
    let rest: unknown;
    try {
      admitRequestBehavior(group, slice, approved, member, withoutRefusedControls(incoming, paths), effectiveBindings);
    } catch (next) {
      // Only another refusal of the request adds to the answer; any other failure leaves it as it was.
      // A refusal only of what leaving the controls out changed (such as a member that needs an
      // explicit tool choice once it is gone) is not one the request as sent meets.
      if (admissionRefusal(next) && !(next instanceof FidelityError && next.issues.every((issue) => paths.includes(issue.path)))) rest = next;
    }
    if (rest === undefined) throw error;
    const issues = [...error.issues, ...(rest instanceof FidelityError ? rest.issues.filter((issue) => !paths.includes(issue.path)) : [])];
    const combined = error instanceof CompiledFidelityRefusal ? new CompiledFidelityRefusal(issues, error.publicReason) : new FidelityError(issues, 'request');
    ALSO_REFUSED.set(combined, { first: error, rest });
    throw combined;
  }
}

function admitRequestBehavior(
  group: CompiledPublicGroup,
  slice: CompiledGroupOperation,
  approved: ApprovedCompiledGroup,
  member: CompiledGroupMember,
  incoming: CanonicalResponseRequest,
  effectiveBindings: readonly BehaviorContractBinding[],
): RequestBehaviorAdmission {
  effectiveBindings = pairedBehaviorBindings(slice.effectiveBehaviorBindings, effectiveBindings);
  // A member's own decisions, not the Group's union, say what it serves.
  const memberOperation = member.binding.deployment.operations.find((operation) => operation.operationId === slice.operationId);
  if (memberOperation === undefined) throw new CompiledGroupError('admitted member operation is missing');
  const choice = incoming.toolChoice;
  const automatic = choice === undefined || choice === null || choice === 'auto' || (typeof choice === 'object' && choice.type === 'allowed_tools' && choice.mode === 'auto');
  if (memberOperation.requiresExplicitToolChoice && incoming.tools?.length && automatic) {
    throw new FidelityError([{ path: '$.toolChoice', feature: 'Tool declarations require an explicit tool choice', fidelity: 'unsupported' }], 'request');
  }
  if (memberOperation.maxToolDefinitions !== undefined && (incoming.tools?.length ?? 0) > memberOperation.maxToolDefinitions) {
    throw new FidelityError([{ path: '$.tools', feature: 'Declared tool count exceeds the deployment maximum', fidelity: 'unsupported' }], 'request');
  }
  const providerHosted = approvedProviderHosted(member.binding);
  if (providerHosted || member.binding.deployment.providerId === 'operator') {
    if (Object.keys(incoming.reasoning?.extensions ?? {}).length > 0) {
      throw unsupportedRequestError('This custom model accepts only typed reasoning controls');
    }
    if (!providerHosted) {
      const nullControl = Object.entries(CANONICAL_PARAMETER_EXTRACTORS).find(([, extract]) => extract(incoming) === null);
      if (nullControl !== undefined) throw unadmittedReasoningControl('This custom model requires a value for an explicit reasoning control', nullControl[0]);
    }
  }
  const own = memberAdmissionFor(incoming, memberOperation, group.group.projectionContract.fidelityCeiling);
  let request = withMemberDefaultEffort(group, slice, member, incoming);
  const synthesized = REASONING_CONTROL_ORIGIN.get(request) === 'group-default';
  if (synthesized) {
    // A synthesized semantic default is not a caller control we can drop or
    // approximate. Refuse the member before ranking or dispatch if either its
    // domain or the public selection cannot state it faithfully.
    for (const bindings of [slice.effectiveBehaviorBindings, effectiveBindings]) {
      const domains = bindings.filter((binding) => approved.behaviorContracts.get(binding.behaviorContractId)?.capabilityId === 'reasoning.control')
        .flatMap((binding) => binding.parameterBindings.filter((parameter) => parameter.parameterId === 'reasoning.effort'))
        .map((parameter) => approved.parameterDomains.get(parameter.parameterDomainId)?.domain);
      if (domains.length === 0 || !domains.every((domain) => domain !== undefined && inParameterDomain(request.reasoning!.effort!, domain))) {
        throw unsupportedRequestError('The selected member cannot state the Group default reasoning effort');
      }
    }
  }
  const dropped: string[] = [];
  const approximated: FidelityDegradation[] = [];
  let effortPinned: FidelityDegradation | undefined;
  const lowersCustom = approvedCompiledCustomToolLowering(member.binding, slice.operationId);
  // Without custom authority, the capability admission below owns the refusal
  // and its original declaration/history/choice location. Representation and
  // effective named-control checks apply only after that authority exists.
  const customBound = effectiveBindings.some((binding) => approved.behaviorContracts.get(binding.behaviorContractId)?.capabilityId === 'tools.custom-roundtrip');
  if (lowersCustom && customBound && CANONICAL_REQUEST_CAPABILITIES['tools.custom-roundtrip']!(request) && !customToolApproximated(slice)) {
    throw unsupportedRequestError('The selected encoder requires approved custom tool representation loss');
  }
  // A member that can't carry a custom tool's grammar refuses it here, so
  // routing passes over it before ranking and on fallback, and refuses the
  // request before dispatch only when no member can. Strict already refuses
  // every translated custom tool, and a member without custom authority
  // leaves the refusal to the capability admission below.
  if (request.fidelity === 'best_effort' && lowersCustom && customBound
    && approvedCompiledCustomGrammarRefused(member.binding, slice.operationId)) {
    const index = request.tools?.findIndex((tool) => tool.type === 'custom' && tool.format != null && tool.format['type'] !== 'text') ?? -1;
    if (index >= 0) {
      throw new FidelityError([{ path: `$.tools[${index}].format`, feature: 'custom tool grammar', fidelity: 'unsupported',
        reason: 'This model receives custom tools as a function taking one string, which cannot carry a grammar.' }], 'request');
    }
  }
  if (approvedCompiledChatControls(member.binding, slice.operationId)) {
    // The selected custom projection carries this choice as a named function.
    // Its representation approval is not evidence of the control guarantee.
    // Native custom projections keep their own choice and need no such fact.
    const controlRequest = typeof request.toolChoice === 'object' && request.toolChoice?.type === 'custom' && lowersCustom && customBound
      ? { ...request, toolChoice: { ...request.toolChoice, type: 'function' as const } }
      : request;
    const controls = CHAT_CONTROL_REQUIREMENTS.filter((control) => control.requested(controlRequest));
    const results = evaluateMemberBehavior(controls.map((control) => ({
      capabilityId: control.capabilityId, parameters: [['control.honoring', 'EXACT']] as const,
      parameterPaths: { 'control.honoring': control.path },
    })), slice.effectiveBehaviorBindings, effectiveBindings, approved.behaviorContracts,
    approved.parameterDomains, { 'control.honoring': 'EXACT' }, slice.operationId);
    const issues: FidelityIssue[] = [];
    // Whether best effort would serve every refused control: each has a reviewed loss.
    let bestEffortServes = true;
    for (const result of results) {
      if (result.kind === 'supported') continue;
      if (result.kind === 'invalid-authority') throw new CompiledGroupError('Invalid classified control authority');
      const control = controls.find((entry) => entry.capabilityId === result.capabilityId);
      if (control === undefined) throw new CompiledGroupError('Invalid classified control authority');
      const decision = own.degradationDecisions.find((candidate) => (
        candidate.operationId === slice.operationId && candidate.when.semanticFeatureId === control.semanticFeatureId
        && candidate.when.canonicalPath === control.path && candidate.semanticClass === 'operational'
        && candidate.action === 'forward_unhonoured' && candidate.resultContract.kind === 'reported-degradation'
        && candidate.resultContract.reportCode === control.reportCode
        && slice.reviewedDegradationApprovals?.some((retained) => sameJson(retained, candidate))
        && memberOperation.reviewedDegradationApprovals?.some((retained) => sameJson(retained, candidate)) === true
      ));
      if (result.kind === 'domain-mismatch' && request.fidelity === 'best_effort' && decision !== undefined) {
        approximated.push({ code: control.reportCode as FidelityDegradation['code'], path: control.path,
          feature: control.capabilityId, action: 'forward_unhonoured', source: 'requested', target: 'unchanged',
          reason: 'The target receives the unchanged control without its honoring guarantee.' });
      } else {
        bestEffortServes &&= result.kind === 'domain-mismatch' && decision !== undefined;
        issues.push({ code: control.reportCode, path: control.path, feature: control.capabilityId,
          fidelity: 'unsupported', reason: result.kind === 'domain-mismatch'
            ? 'The target requires an approved loss of this control guarantee.' : 'This control has no reviewed exact authority.' });
      }
    }
    if (issues.length > 0) {
      // A strict parallel_tool_calls: false that best effort would forward
      // without its guarantee says so, as any other refusal best effort serves.
      const refusal = bestEffortServes && issues.every((issue) => issue.path === '$.parallelToolCalls')
        ? new CompiledFidelityRefusal(issues, 'parallel-tool-calls-false-requires-best-effort')
        : new FidelityError(issues, 'request');
      REFUSED_CONTROLS.set(refusal, [...new Set(issues.map((issue) => issue.path))]);
      throw refusal;
    }
  }
  if (
    slice.requestContractId === 'google.generate-content.request.v2'
    && request.reasoning?.effort !== undefined
    && request.reasoning?.budgetTokens !== undefined
  ) {
    throw unsupportedRequestError(`Group ${group.group.groupId} does not admit simultaneous Google thinking level and token budget`);
  }
  const effortDomains = effectiveBindings
    .filter((binding) => approved.behaviorContracts.get(binding.behaviorContractId)?.capabilityId === 'reasoning.control')
    .flatMap((binding) => binding.parameterBindings.filter((parameter) => parameter.parameterId === 'reasoning.effort'))
    .map((parameter) => approved.parameterDomains.get(parameter.parameterDomainId)?.domain);
  // Anthropic's output effort applies to text and tool calls whether or not the
  // model thinks, so it rides beside the off switch as a native option. Only a
  // same-protocol Group replays it, and only inside its reviewed effort domain.
  const outputEffort = request.providerOptions?.anthropic?.outputConfig?.['effort'];
  if (request.reasoning?.effort === 'none' && memberOperation.effectiveBehaviorBindings.some(
    (binding) => binding.behaviorContractId === 'behavior.chat.reasoning-off-by-default.v1',
  )) {
    // Only a fresh user turn is covered by the reviewed default. Never infer
    // the same behavior for a tool continuation or provider-specific override.
    const input = request.input;
    // OpenAI-compatible hosts can merge both namespaces before encoding.
    const raw = request.providerOptions?.other;
    const overrides = [member.binding.deployment.providerId, 'openai'].some((key) => Object.keys(raw?.[key] ?? {}).length > 0);
    if (request.tools?.length || request.previousResponseId != null || request.providerOptions?.openai !== undefined
      || overrides
      || (typeof input !== 'string' && !(Array.isArray(input) && input.length === 1 && input[0]?.role === 'user'))) {
      throw unsupportedRequestError('The selected deployment cannot guarantee reasoning off for this turn', 'reasoning-effort-unadmitted');
    }
  }
  if (outputEffort !== undefined) {
    if (!sameProtocolTarget(group, slice)) {
      throw requestError(`Group ${group.group.groupId} has no carrier for output_config.effort with thinking.type disabled`);
    }
    if (effortDomains.length === 0 || !effortDomains.every((domain) => domain !== undefined && inParameterDomain(outputEffort, domain))) {
      throw unsupportedRequestError(`Group ${group.group.groupId} rejects behavior parameter reasoning.effort`);
    }
  }
  // A member whose reviewed fidelity admission carries this pin is on an
  // upstream that refuses tools unless effort `none` is stated, and its
  // provider default is not `none`. The claim is the member's own; an effort
  // domain of only `none` says nothing about tools.
  const toolsRequireEffortNone = member.binding.deployment.operations
    .find((operation) => operation.operationId === slice.operationId)
    ?.fidelityAdmission.degradationDecisions.some((decision) => decision.degradationId === TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID) === true;
  if (
    toolsRequireEffortNone
    && (CANONICAL_REQUEST_CAPABILITIES['tools.function-roundtrip']!(request)
      || (customToolApproximated(slice) && CANONICAL_REQUEST_CAPABILITIES['tools.custom-roundtrip']!(request)))
    && request.reasoning?.effort !== 'none'
  ) {
    // The rule itself is the same on every dialect, but the caller-facing reasons name
    // Chat and point at Responses, so only a Chat Group may carry them.
    const chat = group.group.clientDialectId === 'openai.chat-completions';
    // Best effort may state `none` for the caller, where the Group reviews
    // that approximation at the effort's own path; the rest of admission then
    // judges the request as it will be sent.
    const decision = parameterDecision(slice, 'reasoning.effort', 'approximate', own);
    if (decision === undefined) {
      throw unsupportedRequestError(
        `Group ${group.group.groupId} admits tools only with reasoning effort none`,
        chat ? 'chat-tools-require-effort-none' : undefined,
      );
    }
    if (request.fidelity !== 'best_effort') {
      // Strict refuses that reviewed degradation, as it refuses any other.
      const issues = [{
        code: decision.resultContract.reportCode, path: decision.when.canonicalPath,
        feature: 'reasoning effort with tools', fidelity: 'unsupported' as const,
        reason: 'This model takes tools here only with reasoning effort none; best effort states it, and its Responses dialect serves reasoning with tools.',
      }];
      throw chat ? new CompiledFidelityRefusal(issues, 'chat-tools-require-effort-none-or-best-effort') : new FidelityError(issues, 'request');
    }
    effortPinned = {
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path: decision.when.canonicalPath,
      feature: 'reasoning effort with tools',
      action: 'approximate',
      source: request.reasoning?.effort === undefined ? 'provider_default' : String(request.reasoning.effort),
      target: 'none',
      reason: 'This model takes tools here only with reasoning effort none; its Responses dialect serves reasoning with tools.',
    };
    request = { ...request, reasoning: { ...request.reasoning, effort: 'none' } };
  }
  // A member carrying this pin is on an upstream that refuses a required or
  // named tool choice while it reasons, and honours one exactly with effort
  // `none`. Strict leaves it to the Group's other members.
  const forcedChoiceRequiresEffortNone = carriesDecision(memberOperation, FORCED_TOOL_CHOICE_REQUIRES_EFFORT_NONE_DEGRADATION_ID);
  if (forcedChoiceRequiresEffortNone && forcedToolChoice(request) && request.reasoning?.effort !== 'none') {
    const decision = own.degradationDecisions.find((candidate) => candidate.degradationId === FORCED_TOOL_CHOICE_REQUIRES_EFFORT_NONE_DEGRADATION_ID && candidate.action === 'approximate');
    const reason = 'This model takes a required or named tool choice here only with reasoning effort none.';
    if (decision === undefined || request.fidelity !== 'best_effort') {
      // Best effort can state `none` only for an effort the caller left to
      // the provider: a Group default it must send is never changed.
      throw new CompiledFidelityRefusal([{
        code: decision?.resultContract.reportCode ?? 'provider.parameter.unsupported', path: CANONICAL_PARAMETER_PATHS['reasoning.effort']!,
        feature: 'reasoning effort with forced tool choice', fidelity: 'unsupported', reason: `${reason} Best effort states it.`,
      }], decision === undefined || synthesized ? 'forced-tool-choice-requires-effort-none' : 'forced-tool-choice-requires-effort-none-or-best-effort');
    }
    effortPinned = {
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path: decision.when.canonicalPath,
      feature: 'reasoning effort with forced tool choice',
      action: 'approximate',
      source: request.reasoning?.effort == null ? 'provider_default' : String(request.reasoning.effort),
      target: 'none',
      reason,
    };
    request = { ...request, reasoning: { ...request.reasoning, effort: 'none' } };
  }
  // Such a member never receives a seed: best effort omits it where approved for this caller.
  let seedOmitted: FidelityDegradation | undefined;
  if (request.seed != null && memberOperation.fidelityAdmission.degradationDecisions.some(seedDecision)) {
    const decision = own.degradationDecisions.find(seedDecision);
    const reason = 'This model takes no seed here, so it is left out and sampling is not repeatable.';
    if (decision === undefined || request.fidelity !== 'best_effort') {
      throw new FidelityError([{
        code: 'provider.parameter.unsupported', path: '$.seed',
        feature: 'seed', fidelity: 'unsupported', reason: `${reason} Best effort sends the request without it.`,
      }], 'request');
    }
    seedOmitted = {
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path: decision.when.canonicalPath,
      feature: 'seed',
      action: 'omit',
      source: 'seed',
      target: 'provider_default',
      reason,
    };
  }
  // A member that takes named levels but no budget, with the budget each level
  // stands for, serves a budget at best effort as the nearest level. Without
  // that permission the budget is admitted, dropped or refused below.
  let budgetLeveled: RequestBehaviorAdmission['budgetLeveled'];
  const budget = request.reasoning?.budgetTokens;
  const budgetDecision = own.degradationDecisions.find((candidate) => candidate.degradationId === THINKING_BUDGET_AS_LEVEL_DEGRADATION_ID && candidate.action === 'approximate');
  if (
    memberOperation.thinkingBudgetLevels !== undefined && typeof budget === 'number' && request.reasoning?.effort == null
    && budgetDecision !== undefined && request.fidelity === 'best_effort' && !bindsThinkingBudget(effectiveBindings)
  ) {
    const effort = nearestThinkingLevel(memberOperation.thinkingBudgetLevels, budget);
    budgetLeveled = { effort, loss: {
      code: budgetDecision.resultContract.reportCode as FidelityDegradation['code'],
      path: budgetDecision.when.canonicalPath,
      feature: 'thinking budget as level',
      action: 'approximate',
      source: String(budget),
      target: effort,
      reason: 'This model takes named thinking levels here but no token budget, so the budget is sent as the level it is nearest.',
    } };
    request = withBudgetAsLevel(request, effort);
  }
  const bindings = [...new Map(effectiveBindings.map((binding) => [binding.behaviorContractId, binding])).values()];
  const nativeResponses = sameProtocolTarget(group, slice) && slice.providerDialectId === 'openai.responses';
  for (const [capabilityId, requested] of Object.entries(CANONICAL_REQUEST_CAPABILITIES)) {
    // Cache markers are shared canonical retention data. Only an immutable
    // public Responses Group interprets their presence as the compiled
    // Responses capability; Anthropic-native and cross-dialect paths retain
    // their existing target-codec classification.
    if (capabilityId === 'conversation.explicit-cache-breakpoints' && group.group.clientDialectId !== 'openai.responses') continue;
    const chatContinuation = capabilityId === 'continuation.provider-state'
      && slice.providerDialectId === 'openai.chat-completions';
    const chatStatePath = chatContinuation ? chatProviderContinuationStatePath(request) : undefined;
    if (chatContinuation && chatStatePath === undefined) continue;
    // This native-only feature verifies the original envelope fingerprint;
    // synthesized canonical effort does not change its presence or authority.
    const capabilityRequest = capabilityId === 'reasoning.per-message-effort' ? incoming : request;
    if (!requested(capabilityRequest, slice.providerDialectId)) continue;
    if (capabilityId === 'tools.web-search' && admitsTranslatedSearch(group, slice, incoming, own)) continue;
    // Only a caller-selected Messages search can keep its native named
    // choice. This never grants any other hosted tool a forced selection.
    if (capabilityId === 'tools.hosted-tool-choice' && namedSearch(incoming)
      && admitsTranslatedSearch(group, slice, incoming, own)
      && incoming.tools?.every((tool) => tool.type === 'web_search' || declaredToolFamily(tool.type)?.executor !== 'provider')
      && deploymentMessagesWire(member.binding.deployment).toolChoice !== 'ignored') continue;
    const { selected, refusedSearchPath } = requestBindings(capabilityId, capabilityRequest, nativeResponses, bindings, approved.behaviorContracts);
    if (refusedSearchPath !== undefined) {
      throw new CompiledGroupError('The selected member admits only automatic cached web search', {
        kind: 'UnsupportedRequest', publicReason: 'cached-web-search-only', publicValues: [refusedSearchPath],
      });
    }
    const requestedParameters = [...requestedBehaviorParameters(request, capabilityId)].map(([parameterId]) => parameterId);
    // Messages has a separate thinking switch. It does not exercise a
    // named output effort or a manual budget. Keep any other controls bound.
    const nativeOff = capabilityId === 'reasoning.control' && selected.length > 0
      && request.reasoning?.effort === 'none' && memberOperation.providerDialectId === 'anthropic.messages'
      && deploymentMessagesWire(member.binding.deployment).disabledThinking === 'accepted';
    if (nativeOff && requestedParameters.length === 1 && requestedParameters[0] === 'reasoning.effort') continue;
    const droppable = (parameterId: string): boolean => (
      !(parameterId === 'reasoning.effort' && request.reasoning?.effort === 'none')
      && request.fidelity === 'best_effort' && parameterDecision(slice, parameterId, 'drop', own) !== undefined
    );
    if (selected.length === 0) {
      if (requestedParameters.length === 0 || !requestedParameters.every(droppable)) {
        if (chatStatePath !== undefined) throw new FidelityError([{
          path: chatStatePath, feature: 'encrypted reasoning history', fidelity: 'unsupported',
          reason: 'This route cannot replay encrypted reasoning history.',
        }], 'request');
        const refusal = requested.refusal?.(group, slice, request);
        if (refusal !== undefined) throw refusal;
        const message = `Group ${group.group.groupId} does not admit requested behavior ${capabilityId}`;
        if (requestedParameters.includes('reasoning.effort') && !droppable('reasoning.effort')) {
          throw unsupportedRequestError(request.reasoning?.effort === 'none' ? `${message} ($.reasoning.effort cannot be disabled)` : message, 'reasoning-effort-unadmitted');
        }
        const control = requestedParameters.find((parameterId) => !droppable(parameterId) && CANONICAL_PARAMETER_PATHS[parameterId] !== undefined);
        if (control !== undefined) throw unadmittedReasoningControl(message, control);
        const hosted = capabilityId === 'tools.hosted-tool-choice' ? hostedToolWithForcedChoice(request) : -1;
        if (hosted >= 0) throw unsupportedToolError(message, 'hosted-tool-choice-auto-only', hosted, request.tools![hosted]!);
        const nesting = capabilityId === 'tools.namespaced-custom-roundtrip' ? namespaceNestingCustomTool(request) : undefined;
        if (nesting !== undefined) throw unsupportedDeclarationError(message, 'unadmitted-nested-tool', nesting);
        const family = TOOL_FAMILIES.find((entry) => entry.capabilityId === capabilityId && entry.bindingControls.includes('declaration'));
        if (family !== undefined) {
          const familyType = (type: string) => family.callItemTypes.includes(type) || family.outputItemTypes.includes(type);
          const input: readonly unknown[] = Array.isArray(request.input) ? request.input : [];
          const replay = family.bindingControls.includes('input') ? input.findIndex((item) => nativeInputTypes(item).some(familyType)) : -1;
          if (replay >= 0) throw unsupportedToolControl(message, `$.input[${replay}]`, nativeInputTypes(input[replay]).find(familyType)!);
          const declaration = toolDeclarations(request).find(({ tool }) => family.declarationTypes.includes(tool.type));
          if (declaration !== undefined) throw unsupportedDeclarationError(message, 'unadmitted-tool', declaration);
          const choice = request.toolChoice;
          if (choice !== undefined && choice !== null && typeof choice === 'object') {
            const targets = choice.type === 'allowed_tools' ? choice.tools : [choice];
            const target = targets.findIndex((entry) => family.toolChoiceTargets.includes(entry.type));
            if (target >= 0) {
              const path = choice.type === 'allowed_tools' ? `$.tool_choice.tools[${target}]` : '$.tool_choice';
              throw unsupportedToolControl(message, path, targets[target]!.type);
            }
          }
        }
        // A declared custom tool is what asks for custom round trips, so the
        // refusal names it; history or a tool choice alone stays unnamed.
        const custom = capabilityId === 'tools.custom-roundtrip' ? toolDeclarations(request).find(({ tool }) => tool.type === 'custom') : undefined;
        if (custom !== undefined) throw unsupportedDeclarationError(message, 'unadmitted-tool', custom);
        throw new CompiledGroupError(message, { kind: 'UnsupportedRequest', publicReason: 'capability-unadmitted', publicValues: [capabilityId] });
      }
      dropped.push(...requestedParameters);
      continue;
    }
    const admittedParameterIds = new Set(selected.flatMap((binding) => binding.parameterBindings.map((parameter) => parameter.parameterId)));
    const effortValues = (): readonly string[] => {
      const values = [...new Set(selected.flatMap((binding) => binding.parameterBindings
        .filter((parameter) => parameter.parameterId === 'reasoning.effort')
        .flatMap((parameter) => {
          const domain = approved.parameterDomains.get(parameter.parameterDomainId)?.domain;
          return domain?.kind === 'enum' ? domain.values.map(String) : [];
        })))].filter((value) => selected.every((binding) => binding.parameterBindings
          .filter((parameter) => parameter.parameterId === 'reasoning.effort')
          .every((parameter) => inParameterDomain(value, approved.parameterDomains.get(parameter.parameterDomainId)?.domain ?? { kind: 'enum', values: [] }))));
      return clientEffortValues(values, group.group.clientDialectId, providerHosted);
    };
    // A standalone switch grants no positive effort levels. Preserve a
    // reviewed unbound-effort drop for those levels only.
    const switchOnly = request.reasoning?.effort != null && request.reasoning.effort !== 'none'
      && memberOperation.effectiveBehaviorBindings.some(({ behaviorContractId: id }) =>
        id === 'behavior.chat.disable-thinking-switch.v1' || id === 'behavior.chat.reasoning-off-by-default.v1')
      && effortValues().every((value) => value === 'none');
    const capabilityDropped: string[] = [];
    for (const parameterId of requestedParameters) {
      if (nativeOff && parameterId === 'reasoning.effort') continue;
      const offSwitch = parameterId === 'reasoning.effort' && request.reasoning?.effort === 'none';
      // Native Messages fallback analysis checks each wire separately and
      // identifies the failing target. Translated requests lack that envelope.
      const refusedSwitch = offSwitch && memberOperation.providerDialectId === 'anthropic.messages' && !sameProtocolTarget(group, slice);
      if (admittedParameterIds.has(parameterId) && !refusedSwitch
        && !(switchOnly && parameterId === 'reasoning.effort' && droppable(parameterId))) continue;
      if (!droppable(parameterId)) {
        if (offSwitch) {
          // The model cannot turn thinking off, so the caller is told which
          // efforts it does take.
          throw new CompiledGroupError(`Group ${group.group.groupId} rejects behavior parameter ${parameterId}`, {
            kind: 'UnsupportedRequest',
            publicReason: 'reasoning-effort-value-unadmitted',
            publicValues: effortValues(),
          });
        }
        // Codex asks for a summary on every model it has no metadata for, so
        // a Responses caller is told which control to stop sending.
        const message = `Group ${group.group.groupId} does not admit behavior parameter ${parameterId}`;
        if (parameterId === 'reasoning.summary' && group.group.clientDialectId === 'openai.responses') {
          throw unsupportedRequestError(message, 'reasoning-summary-unadmitted');
        }
        throw unadmittedReasoningControl(message, parameterId);
      }
      capabilityDropped.push(parameterId);
    }
    dropped.push(...capabilityDropped);
    // Every control the caller sent here is dropped, so this Group is not
    // exercising the behavior and its required parameters do not apply.
    if (requestedParameters.length > 0 && capabilityDropped.length === requestedParameters.length) continue;
    const stated = requestedParameters.filter((parameterId) => !capabilityDropped.includes(parameterId) && !(nativeOff && parameterId === 'reasoning.effort'));
    // A request exercises a binding by stating one of its parameters. Once it
    // exercises some, the bindings it leaves untouched are alternatives it did
    // not choose, so their required parameters do not apply. A request that
    // exercises none is still held to every binding.
    // Do not collapse same-label contracts: every exact exercised trusted
    // identity gets its own required-parameter/domain admission.
    for (const binding of exercisedBehaviorBindings(selected, stated)) {
      const definition = approved.behaviorContracts.get(binding.behaviorContractId);
      if (definition === undefined) throw new CompiledGroupError(`Group ${group.group.groupId} selects an unknown behavior contract`);
      const required = new Map(definition.parameterRequirements.map((parameter) => [parameter.parameterId, parameter.required]));
      for (const parameter of binding.parameterBindings) {
        const domain = approved.parameterDomains.get(parameter.parameterDomainId);
        if (domain === undefined || domain.parameterId !== parameter.parameterId) {
          throw new CompiledGroupError(`Group ${group.group.groupId} has an unknown behavior parameter domain`);
        }
        if (!Object.hasOwn(CANONICAL_PARAMETER_EXTRACTORS, parameter.parameterId)) continue;
        if (capabilityDropped.includes(parameter.parameterId) || (nativeOff && parameter.parameterId === 'reasoning.effort')) continue;
        const value = requestedParameter(request, parameter.parameterId);
        if (value === undefined || value === null) {
          if (required.get(parameter.parameterId) === true) {
            throw requestError(`Group ${group.group.groupId} requires behavior parameter ${parameter.parameterId}`);
          }
          continue;
        }
        if (!inParameterDomain(value, domain.domain)) {
          const message = `Group ${group.group.groupId} rejects behavior parameter ${parameter.parameterId}`;
          // A Responses caller asking for a summary style the Group doesn't
          // take is told which one it does.
          if (
            parameter.parameterId === 'reasoning.summary'
            && group.group.clientDialectId === 'openai.responses'
            && domain.domain.kind === 'enum'
          ) {
            throw new CompiledGroupError(message, {
              kind: 'UnsupportedRequest',
              publicReason: 'reasoning-summary-value-unadmitted',
              publicValues: domain.domain.values.map(String),
            });
          }
          if (parameter.parameterId === 'reasoning.effort' && domain.domain.kind === 'enum') {
            throw new CompiledGroupError(message, {
              kind: 'UnsupportedRequest',
              publicReason: 'reasoning-effort-value-unadmitted',
              publicValues: effortValues(),
            });
          }
          throw unsupportedRequestError(message);
        }
      }
    }
    // A reviewed approximation at an admitted control's path means the target
    // serves it only approximately, for example a named effort on a model that
    // takes only a manual thinking budget. Stating it is the degradation.
    for (const parameterId of stated) {
      // The pins above own this path's approximation on such a member.
      if (parameterId === 'reasoning.effort' && (toolsRequireEffortNone || forcedChoiceRequiresEffortNone)) continue;
      const decision = parameterDecision(slice, parameterId, 'approximate', own);
      if (decision === undefined) continue;
      approximated.push({
        code: decision.resultContract.reportCode as FidelityDegradation['code'],
        path: decision.when.canonicalPath,
        feature: `reasoning control ${parameterId}`,
        action: 'approximate',
        source: parameterId,
        reason: 'This Group serves the control only approximately on its target.',
      });
    }
  }
  if (synthesized && (effortPinned !== undefined || dropped.includes('reasoning.effort') || approximated.some((loss) => loss.path === CANONICAL_PARAMETER_PATHS['reasoning.effort']))) {
    // A pin names what the caller can send instead of the Group's default.
    const pinReason: CompiledGroupPublicReason | undefined = effortPinned?.feature === 'reasoning effort with forced tool choice' ? 'forced-tool-choice-requires-effort-none'
      : effortPinned !== undefined && group.group.clientDialectId === 'openai.chat-completions' ? 'chat-tools-require-effort-none' : undefined;
    throw unsupportedRequestError(pinReason === 'forced-tool-choice-requires-effort-none'
      ? 'a required or named tool_choice on this model needs reasoning effort "none"; send "none", or send tool_choice "auto"'
      : 'The selected member cannot preserve the exact Group default reasoning effort', pinReason);
  }
  if (approximated.length > 0 && request.fidelity !== 'best_effort') {
    const issues = approximated.map(({ code, path, feature, reason }) => ({ code, path, feature, reason, fidelity: 'unsupported' as const }));
    // An effort the Group serves only approximately is the refusal a strict
    // caller most often meets, so it says how to get the request served.
    if (approximated.some((issue) => issue.path === CANONICAL_PARAMETER_PATHS['reasoning.effort'])) {
      throw new CompiledFidelityRefusal(issues, 'reasoning-effort-requires-best-effort');
    }
    throw new FidelityError(issues, 'request');
  }
  return {
    dropped, approximated,
    ...(effortPinned === undefined ? {} : { effortPinned }),
    ...(budgetLeveled === undefined ? {} : { budgetLeveled }),
    ...(seedOmitted === undefined ? {} : { seedOmitted }),
  };
}

/**
 * The fidelity policy a Group serves a request under. `best_effort` unlocks
 * only the Group's reviewed degradations, so a Group that admits none serves
 * it exactly as strict.
 */
export function admittedFidelityPolicy(group: CompiledPublicGroup, requested: FidelityPolicy | undefined): FidelityPolicy {
  return sliceFidelityPolicy(group, singleWireOperation(group.group), requested);
}

function sliceFidelityPolicy(group: CompiledPublicGroup, slice: CompiledGroupOperation, requested: FidelityPolicy | undefined): FidelityPolicy {
  const admission = slice.fidelityAdmission;
  const policy = requested ?? admission.defaultMode;
  if (admission.requestModes.includes(policy)) return policy;
  if (policy === 'best_effort' && admission.requestModes.includes('strict')) return 'strict';
  throw unsupportedRequestError(`Group ${group.group.groupId} rejects fidelity policy ${policy}`);
}

function assertedRequest(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): CanonicalResponseRequest {
  // The public alias comes solely from the resolved Group. Core replaces it
  // with the admitted upstream model for the singleton native route.
  const asserted = { ...request, model: group.group.publicModelId, fidelity: sliceFidelityPolicy(group, slice, request.fidelity) };
  if (request.fidelity === undefined) DEFAULTED_FIDELITY.add(asserted);
  return asserted;
}

const FOREIGN_REASONING_PATH = '$.input';
const FOREIGN_REASONING_FEATURE = 'operational.foreign-reasoning-replay';

// The signed replay families each target can read back, keyed by its sealed
// continuation domain: two providers can share a wire (xAI and OpenAI both
// speak Responses) and still read only their own state. A reasoning item
// signed by any other provider is history the target cannot interpret.
const NATIVE_REPLAY_STATE_TYPES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'anthropic.messages.conversation': ['anthropic.thinking', 'anthropic.redacted_thinking'],
  'minimax.messages.conversation': ['minimax.thinking'],
  // xAI serves grok on the Messages wire, so its thinking arrives in Anthropic's
  // shape, signed by xAI. It holds its own domain: neither host can read the
  // other's signature, and a Group serving both would retry on the other member.
  'xai.messages.conversation': ['anthropic.thinking', 'anthropic.redacted_thinking'],
  // Meta serves Muse on the Messages wire under its own signature custody.
  'meta.messages.conversation': ['anthropic.thinking', 'anthropic.redacted_thinking'],
  // Z.ai's GLM thinking blocks are interchangeable with those of the other GLM
  // Messages hosts (Baseten, Verda, FriendliAI, GMI Cloud), which share this
  // domain: each accepts the others' blocks, and none checks a signature.
  'zai.messages.conversation': ['anthropic.thinking', 'anthropic.redacted_thinking'],
  // Alibaba serves Qwen on the Messages wire; its thinking returns unsigned.
  'alibaba.messages.conversation': ['anthropic.thinking', 'anthropic.redacted_thinking'],
  'google.generate-content.conversation': ['google.thought_signature'],
  // Gemini on Vertex holds its own domain, reading its family's state type:
  // Vertex and the Gemini API refuse each other's signatures (compiler.ts).
  // Claude on Vertex shares the Anthropic Messages domain.
  'vertex.generate-content.conversation': ['google.thought_signature'],
  'openai.responses.conversation': ['openai.reasoning', 'openai.audio'],
  // Azure OpenAI reads OpenAI's state types but refuses OpenAI's encrypted
  // items (and OpenAI Azure's); a Group serving both retries that refusal on
  // the other host.
  'azure.responses.conversation': ['openai.reasoning', 'openai.audio'],
  'xai.responses.conversation': ['xai.reasoning'],
  // Bedrock Runtime's OpenAI-compatible Responses API reads OpenAI's reasoning
  // state but refuses another host's encrypted items, so it holds its own
  // domain. The surface serves no audio: an audio item stays foreign here.
  'amazon-bedrock-runtime.responses.conversation': ['openai.reasoning'],
  // Nebius's Responses API, under its own custody of OpenAI-shaped reasoning.
  'nebius.responses.conversation': ['openai.reasoning'],
  'upstage.responses.conversation': ['openai.reasoning'],
  'wafer.responses.conversation': ['openai.reasoning'],
  'bedrock.converse.conversation': ['bedrock.reasoning', 'bedrock.redacted_reasoning'],
  'openai.chat-completions.conversation': [],
});

// A public reasoning id decodes as an OpenAI reference whoever produced it;
// the router's id prefix is what names xAI's, on any carrier.
function replayStateKinds(item: InputItem): readonly string[] {
  if (xaiReasoningOrigin(item)) return ['xai.reasoning'];
  if (item.type !== 'reasoning' || !Array.isArray(item.providerState)) return [];
  return item.providerState.flatMap((state) => state !== null && typeof state === 'object' ? [state.type] : []);
}

/** The provider state types a continuation domain reads as its own; undefined for a domain with no row. */
export function nativeReplayStateTypes(continuationDomainId: string): readonly string[] | undefined {
  return Object.hasOwn(NATIVE_REPLAY_STATE_TYPES, continuationDomainId) ? NATIVE_REPLAY_STATE_TYPES[continuationDomainId] : undefined;
}

function foreignSignedReasoningItem(operation: CompiledGroupOperation, item: InputItem, includeRequested: boolean): boolean {
  const kinds = replayStateKinds(item);
  if (kinds.length === 0) return false;
  // A Chat target's own replay is the router's plain envelope or the item's
  // visible text; its codec replays that, or refuses a mismatched echo.
  if (operation.providerDialectId === 'openai.chat-completions' && chatReasoningReplay(item, includeRequested) !== undefined) return false;
  const own = NATIVE_REPLAY_STATE_TYPES[operation.continuationDomainId];
  if (own === undefined) return false;
  return kinds.some((kind) => !own.includes(kind));
}

/**
 * A reasoning item the router minted on one provider's signed lane carries no
 * state another provider can read. A Group that declares the drop loses the
 * item rather than the resumed turn, on a shared wire as much as across
 * dialects; nothing is re-signed or re-interpreted.
 */
function dropForeignReasoningState(
  group: CompiledPublicGroup,
  slice: CompiledGroupOperation,
  request: CanonicalResponseRequest,
  defaulted: boolean,
): { readonly request: CanonicalResponseRequest; readonly degradations: readonly FidelityDegradation[] } {
  const decision = slice.fidelityAdmission.degradationDecisions.find((candidate) => (
    candidate.when.canonicalPath === FOREIGN_REASONING_PATH && candidate.when.semanticFeatureId === FOREIGN_REASONING_FEATURE && candidate.action === 'omit'
  ));
  // Strict, or a best effort the caller did not ask for under a permission-only
  // drop, keeps the state, so admission names the capability the history needs.
  if (decision === undefined) return { request, degradations: [] };
  if (request.fidelity !== 'best_effort' || (defaulted && decision.defaultEligible === false)) {
    // A Group that signs its own tool turns admits signed tool state, so
    // another provider's signature on a call would reach a codec that can
    // only refuse its path.
    if (withoutForeignToolCallSignatures(slice, request) !== request) {
      throw new CompiledGroupError(`Group ${group.group.groupId} does not admit requested behavior continuation.signed-tool-state`, {
        kind: 'UnsupportedRequest', publicReason: 'capability-unadmitted', publicValues: ['continuation.signed-tool-state'],
      });
    }
    return { request, degradations: [] };
  }
  const degradation = (feature: string, source: string, target: string, reason: string): FidelityDegradation => ({
    code: decision.resultContract.reportCode as FidelityDegradation['code'],
    path: FOREIGN_REASONING_PATH, feature, action: decision.action, source, target, reason,
  });
  const degradations: FidelityDegradation[] = [];
  let dropped = request;
  const declared = request.input;
  if (Array.isArray(declared)) {
    const includeRequested = encryptedReasoningRequested(request);
    const input = declared.filter((item) => !foreignSignedReasoningItem(slice, item, includeRequested));
    if (input.length !== declared.length) {
      dropped = omitCompiledAnthropicReasoning(request, input);
      degradations.push(degradation('foreign signed reasoning item', 'reasoning.signed-state', 'provider_history_without_reasoning',
        'The item carries another provider\'s signed reasoning state, which this target cannot read or replay.'));
    }
  }
  const unsigned = withoutForeignToolCallSignatures(slice, dropped);
  if (unsigned !== dropped) {
    dropped = unsigned;
    degradations.push(degradation('foreign signed tool call', 'continuation.signed-tool-state', 'provider_history_without_signature',
      'The tool call carries another provider\'s thought signature, which this target cannot read; the call and its output are kept.'));
  }
  return { request: dropped, degradations };
}

/**
 * Gemini signs the function call itself. A target outside Google's
 * continuation domains cannot read that signature, so the call keeps its
 * name, arguments and output and loses only the signature. A preserved
 * native Messages body keeps its own bytes, so it is left to refuse.
 */
function withoutForeignToolCallSignatures(slice: CompiledGroupOperation, request: CanonicalResponseRequest): CanonicalResponseRequest {
  const own = NATIVE_REPLAY_STATE_TYPES[slice.continuationDomainId];
  if (own === undefined || own.includes('google.thought_signature') || hasNativeRequestEnvelope(request)) return request;
  let changed = false;
  const strip = (items: readonly InputItem[]): readonly InputItem[] => items.map((item) => {
    // A function call's only replay state is Google's signature.
    if (item.type !== 'function_call' || item.providerState?.[0]?.type !== 'google.thought_signature') return item;
    changed = true;
    const { providerState: _signature, ...call } = item;
    return call;
  });
  const input = Array.isArray(request.input) ? strip(request.input) : undefined;
  const instructions = Array.isArray(request.instructions) ? strip(request.instructions) : undefined;
  if (!changed) return request;
  return carryRequestAdmission(request, {
    ...request,
    ...(input === undefined ? {} : { input }),
    ...(instructions === undefined ? {} : { instructions }),
  });
}

/**
 * The one identity every member of a Group serves: its continuation domain and
 * the provider and upstream model of its deployments. A Group whose members
 * differ has none, so it replays no client-held state.
 */
function groupReasoningOrigin(group: CompiledPublicGroup, slice: CompiledGroupOperation): ReasoningOrigin | undefined {
  const deployments = (APPROVED_GROUPS.get(group)?.members ?? []).map((member) => member.binding.deployment);
  const first = deployments[0];
  if (first === undefined || deployments.some((deployment) => deployment.providerId !== first.providerId || deployment.upstreamModelId !== first.upstreamModelId)) return undefined;
  return { provider: first.providerId, continuationDomain: slice.continuationDomainId, model: first.upstreamModelId };
}

// Replay capabilities a client-held reasoning carrier can ask a Group for.
const CARRIED_REPLAY_CAPABILITIES = ['continuation.provider-state', 'reasoning.signed-state', 'reasoning.redacted-state'] as const;

function admittedReplayCapabilities(group: CompiledPublicGroup, slice: CompiledGroupOperation): ReadonlySet<string> {
  const approved = APPROVED_GROUPS.get(group);
  return new Set(slice.effectiveBehaviorBindings
    .map((binding) => approved?.behaviorContracts.get(binding.behaviorContractId)?.capabilityId)
    .filter((capabilityId): capabilityId is string => capabilityId !== undefined && (CARRIED_REPLAY_CAPABILITIES as readonly string[]).includes(capabilityId)));
}

/** The carrier for output a Group served, which it emits only for state its own bindings admit back. */
function servingResponseCarrier(serving: CompiledPublicGroup, deploymentId: string): ResponseCarrier | undefined {
  const deployment = APPROVED_GROUPS.get(serving)?.members.find((member) => member.deploymentId === deploymentId)?.binding.deployment;
  const slice = singleWireOperation(serving.group);
  const capabilities = admittedReplayCapabilities(serving, slice);
  // State a mixed Group carries back could never replay: its echo has no one identity to match.
  const origin = groupReasoningOrigin(serving, slice);
  if (deployment === undefined || capabilities.size === 0 || origin === undefined) return undefined;
  const served = { provider: deployment.providerId, continuationDomain: slice.continuationDomainId, model: deployment.upstreamModelId };
  return sameReasoningOrigin(origin, served) ? { origin, capabilities } : undefined;
}

/**
 * A Chat or Messages client's router carrier is read only by a Group whose
 * sealed bindings admit every replay capability the carried state needs.
 * Any other Group serves the request exactly as it would without the carrier
 * being understood: Chat's unrepresentable history field, or a Messages
 * signature that is opaque native bytes.
 */
function adoptCarriedReasoning(
  group: CompiledPublicGroup,
  slice: CompiledGroupOperation,
  request: CanonicalResponseRequest,
): { readonly request: CanonicalResponseRequest; readonly degradations: readonly FidelityDegradation[] } {
  const admitted = admittedReplayCapabilities(group, slice);
  const dialect = slice.providerDialectId;
  const needs = (item: InputItem): boolean => CARRIED_REPLAY_CAPABILITIES.every((capabilityId) => admitted.has(capabilityId)
    || CANONICAL_REQUEST_CAPABILITIES[capabilityId]?.({ ...request, input: [item] }, dialect) !== true);
  if (group.group.clientDialectId === 'anthropic.messages') {
    const carried = compiledAnthropicOpenAiReasoning(request);
    if (carried.size === 0) return { request, degradations: [] };
    // The Anthropic wire would take the router's envelope, well-formed or
    // not, as a native signature, whichever continuation domain it serves;
    // its bytes never reach it.
    if (dialect === 'anthropic.messages') {
      return dropOrRefuseCarried(slice, request, (item) => carried.has(item));
    }
    if (!admitted.has('continuation.provider-state')) return { request, degradations: [] };
    const replacements = new Map<InputItem, Extract<InputItem, { readonly type: 'reasoning' }>>();
    for (const [item, entry] of carried) {
      if ('invalid' in entry) throw requestError(entry.invalid);
      if (item.type !== 'reasoning') continue;
      const { origin, itemId, encryptedContent } = entry.carrier;
      const text = [...item.content, ...item.summary].map((part) => part.text).join('');
      replacements.set(item, withReasoningOrigin({
        type: 'reasoning', id: itemId, assistantMessageId: item.assistantMessageId, content: [],
        summary: text === '' ? [] : [{ type: 'summary_text', text }],
        encryptedContent, providerState: [{ type: 'openai.reasoning', itemId, encryptedContent }],
      }, origin));
    }
    return { request: [...replacements.values()].every(needs) ? withCompiledAnthropicReasoning(request, replacements) : request, degradations: [] };
  }
  return { request: adoptChatReasoningDetails(request, admitted, needs), degradations: [] };
}

function adoptChatReasoningDetails(request: CanonicalResponseRequest, admitted: ReadonlySet<string>, needs: (item: InputItem) => boolean): CanonicalResponseRequest {
  const ingress = request.extensions?.[CHAT_REASONING_ECHO_EXTENSION];
  const alternative = ingress?.[CHAT_REASONING_DETAILS_KEY];
  if (ingress === undefined || alternative === undefined) return request;
  const { [CHAT_REASONING_DETAILS_KEY]: _carried, ...today } = ingress;
  const unread = { ...request, extensions: { ...request.extensions, [CHAT_REASONING_ECHO_EXTENSION]: today } };
  if (admitted.size === 0 || alternative === null || typeof alternative !== 'object' || Array.isArray(alternative)) return unread;
  const carrier = alternative as JsonObject;
  if (typeof carrier['invalid'] === 'string') throw requestError(carrier['invalid']);
  const decoded: unknown = carrier['input'];
  assertCanonicalInput(decoded, '$.input');
  if (!Array.isArray(decoded)) throw new CompiledGroupError('Chat reasoning_details carrier is not canonical history');
  const input: readonly InputItem[] = decoded;
  if (!input.filter((item) => reasoningOrigin(item) !== undefined).every(needs)) return unread;
  const { [CHAT_REASONING_ECHO_EXTENSION]: _ingress, ...extensions } = request.extensions ?? {};
  const carriedIngress = carrier['ingress'];
  const { extensions: _extensions, ...rest } = request;
  const withExtensions = carriedIngress === undefined ? extensions : { ...extensions, [CHAT_REASONING_ECHO_EXTENSION]: carriedIngress as JsonObject };
  return { ...rest, input, ...(Object.keys(withExtensions).length > 0 ? { extensions: withExtensions } : {}) };
}

/**
 * The origin tag has done its work once the request is admitted and
 * projected; no provider codec or stored history sees it.
 */
function withoutCarriedOrigins(request: CanonicalResponseRequest): CanonicalResponseRequest {
  if (!Array.isArray(request.input)) return request;
  const replacements = new Map<InputItem, Extract<InputItem, { readonly type: 'reasoning' }>>();
  for (const item of request.input) if (item.type === 'reasoning' && reasoningOrigin(item) !== undefined) replacements.set(item, withoutReasoningOrigin(item));
  return replacements.size === 0 ? request : withCompiledAnthropicReasoning(request, replacements);
}

/**
 * Reasoning state a Chat or Messages client carried back replays only to the
 * provider, continuation domain and model that produced it, and only where the
 * Group's sealed bindings admit that replay. Anything else never reaches the
 * target: on Chat it becomes the plain echo its visible text already is, which
 * the projection replays, omits and discloses, or refuses; on Messages it is
 * the foreign signed state the Group drops or refuses.
 */
function gateCarriedReasoning(
  group: CompiledPublicGroup,
  slice: CompiledGroupOperation,
  request: CanonicalResponseRequest,
): { readonly request: CanonicalResponseRequest; readonly degradations: readonly FidelityDegradation[] } {
  const declared = request.input;
  if (!Array.isArray(declared) || !declared.some((item) => reasoningOrigin(item) !== undefined)) return { request, degradations: [] };
  const serving = groupReasoningOrigin(group, slice);
  const own = NATIVE_REPLAY_STATE_TYPES[slice.continuationDomainId] ?? [];
  const admitted = admittedReplayCapabilities(group, slice);
  const dialect = slice.providerDialectId;
  const mismatched = (item: InputItem): boolean => {
    const origin = reasoningOrigin(item);
    return origin !== undefined && (serving === undefined || !sameReasoningOrigin(origin, serving)
      || !replayStateKinds(item).every((kind) => own.includes(kind))
      || CARRIED_REPLAY_CAPABILITIES.some((capabilityId) => !admitted.has(capabilityId) && CANONICAL_REQUEST_CAPABILITIES[capabilityId]?.({ ...request, input: [item] }, dialect) === true));
  };
  if (!declared.some(mismatched)) return { request, degradations: [] };
  if (group.group.clientDialectId === 'openai.chat-completions') {
    const ingress = request.extensions?.[CHAT_REASONING_ECHO_EXTENSION];
    const input = declared.map((item): InputItem => item.type !== 'reasoning' || !mismatched(item) ? item : {
      type: 'reasoning', assistantMessageId: item.assistantMessageId, summary: [],
      content: [...item.content, ...(item.content.length > 0 ? [] : item.summary)].map((part) => ({ type: 'reasoning_text' as const, text: part.text })),
      extensions: { [CHAT_REASONING_ECHO_EXTENSION]: { reasoningContentEcho: true } },
    });
    const echo = { ...ingress, unsignedReasoningEcho: true, ...(ingress === undefined || ingress['replayable'] === true ? { replayable: true } : {}) };
    return { request: { ...request, input, extensions: { ...request.extensions, [CHAT_REASONING_ECHO_EXTENSION]: echo } }, degradations: [] };
  }
  return dropOrRefuseCarried(slice, request, mismatched);
}

/** Carried reasoning the target cannot replay: the Group's reviewed foreign-state drop, or a refusal. */
function dropOrRefuseCarried(
  slice: CompiledGroupOperation,
  request: CanonicalResponseRequest,
  foreign: (item: InputItem) => boolean,
): { readonly request: CanonicalResponseRequest; readonly degradations: readonly FidelityDegradation[] } {
  const declared = Array.isArray(request.input) ? request.input : [];
  const decision = slice.fidelityAdmission.degradationDecisions.find((candidate) => (
    candidate.when.canonicalPath === FOREIGN_REASONING_PATH && candidate.when.semanticFeatureId === FOREIGN_REASONING_FEATURE && candidate.action === 'omit'
  ));
  if (decision === undefined) {
    throw new FidelityError([{ path: FOREIGN_REASONING_PATH, feature: 'reasoning state from another provider or model', fidelity: 'unsupported' }], 'request');
  }
  return {
    request: omitCompiledAnthropicReasoning(request, declared.filter((item) => !foreign(item))),
    degradations: [{
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path: FOREIGN_REASONING_PATH,
      feature: 'foreign signed reasoning item',
      action: decision.action,
      source: 'reasoning.signed-state',
      target: 'provider_history_without_reasoning',
      reason: 'The item carries reasoning state another provider or model produced, which this target cannot read or replay.',
    }],
  };
}

const TOOL_PROJECTION_PATH = '$.tools';
const NAMESPACED_TOOL_SEPARATOR = '__';

function namespacedToolName(namespace: string, name: string): string {
  return `${namespace}${NAMESPACED_TOOL_SEPARATOR}${name}`;
}

// Only reviewed projections may translate an unconstrained custom tool to
// a function taking one string and map its calls back.
function customToolProjectionFeature(): string | undefined {
  const rule = declaredToolFamily('custom')?.crossDialect;
  return typeof rule === 'object' ? rule.semanticFeatureId : undefined;
}

function customToolApproximated(slice: CompiledGroupOperation): boolean {
  const semanticFeatureId = customToolProjectionFeature();
  return semanticFeatureId !== undefined && toolProjectionDecision(slice, semanticFeatureId) !== undefined;
}

// Continuation domains whose upstream has no custom tool: its codec sends one
// as a string function, so a Group serves it only by declaring that
// approximation, and a catalogue that drops the decision narrows it away.
const NO_NATIVE_CUSTOM_TOOL_DOMAINS = new Set<string>(['xai.responses.conversation']);

function assertCustomToolAuthority(slice: CompiledGroupOperation, declared: readonly ToolDefinition[]): void {
  if (!NO_NATIVE_CUSTOM_TOOL_DOMAINS.has(slice.continuationDomainId) || customToolApproximated(slice)) return;
  const index = declared.findIndex((tool) => {
    const rule = declaredToolFamily(tool.type)?.crossDialect;
    return typeof rule === 'object' && rule.semanticFeatureId === 'operational.custom-tool';
  });
  if (index >= 0) throw unsupportedToolError('Group request has an unadmitted tool family', 'unadmitted-tool', index, declared[index]!);
}

function declaresToolProjection(slice: CompiledGroupOperation): boolean {
  return slice.fidelityAdmission.degradationDecisions.some((decision) => decision.when.canonicalPath === TOOL_PROJECTION_PATH);
}

function toolProjectionDecision(slice: CompiledGroupOperation, semanticFeatureId: string) {
  return slice.fidelityAdmission.degradationDecisions.find((decision) => (
    decision.when.canonicalPath === TOOL_PROJECTION_PATH && decision.when.semanticFeatureId === semanticFeatureId
  ));
}

/** The target has only a current tool list. Never promote a previous turn's tools into it. */
function replayedNamespaceDeclarations(input: readonly InputItem[]): readonly number[] {
  const user = input.findLastIndex((item) => item.type === 'message' && item.role === 'user');
  const previousTurn = input.slice(0, user < 0 ? 0 : user).findLastIndex((item) => (
    item.type === 'function_call' || item.type === 'custom_tool_call' || (item.type === 'message' && item.role === 'assistant')
  ));
  return input.flatMap((item, index) => (
    index < previousTurn && item.type === 'additional_tools' && item.role === 'developer'
      && item.tools.length > 0 && item.tools.every((tool) => tool.type === 'namespace') ? [index] : []
  ));
}

const CACHED_TRANSLATION = 'translate-cached-web-search';

function searchTranslation(decision: FidelityAdmission['degradationDecisions'][number]): boolean {
  if (decision.action !== 'approximate' || decision.when.semanticFeatureId !== 'operational.hosted-tool-access'
    || decision.when.canonicalPath !== TOOL_PROJECTION_PATH) return false;
  const report = decision.resultContract.reportCode;
  if (decision.degradationId === CACHED_TRANSLATION) return report === 'provider.degradation.responses.cached_search_as_live_search';
  return report === 'provider.degradation.hosted_web_search_translated'
    && (decision.degradationId === 'translate-hosted-web-search'
      || (decision.degradationId === 'translate-hosted-web-search-explicit' && decision.defaultEligible === false));
}

function searchDecision(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest, cached = false, admission = slice.fidelityAdmission) {
  return request.fidelity === 'best_effort' ? searchGrant(group, admission, cached) : undefined;
}

function searchGrant(group: CompiledPublicGroup, admission: FidelityAdmission, cached = false) {
  return admission.degradationDecisions.find((decision) =>
    searchTranslation(decision) && (decision.degradationId === CACHED_TRANSLATION) === cached
    && decision.clientDialectId === group.group.clientDialectId);
}

function namedSearch(request: CanonicalResponseRequest): boolean {
  return typeof request.toolChoice === 'object' && request.toolChoice?.type === 'web_search';
}

// Responses defaults to live access. Only the exact boolean option is
// redundant. A filter or any other extension still needs its own translation.
function plainSearchAccess(tool: ToolDefinition, access: boolean): boolean {
  return tool.type === 'web_search' && sameJson(tool, {
    type: 'web_search', extensions: { 'openai.responses': { external_web_access: access } },
  });
}

function portableSearch(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest, tool: ToolDefinition): boolean {
  const messages = group.group.clientDialectId === 'anthropic.messages' && slice.providerDialectId === 'anthropic.messages';
  // A provider without an enforceable use limit must never receive an
  // unbounded search in its place. Preserve a caller's named choice as well.
  return (tool.type === 'web_search' || (tool.type === 'web_search_preview' && group.group.clientDialectId === 'openai.responses'))
    && (Object.keys(tool).length === 1 || (group.group.clientDialectId === 'openai.responses' && plainSearchAccess(tool, true))
      || (messages && validAnthropicSearchOptions(tool) !== undefined))
    && (request.toolChoice == null || request.toolChoice === 'auto' || (messages && namedSearch(request)))
    && !requestsGeminiBuiltIn(request, 'googleSearch')
    && !request.tools?.some((entry) => 'name' in entry && (entry.name === 'web_search' || entry.name === 'web_fetch'))
    && toolDeclarations(request).filter(({ tool: entry }) =>
      declaredToolFamily(entry.type)?.capabilityId === 'tools.web-search').length === 1;
}

function plainCachedSearch(request: CanonicalResponseRequest, tool: ToolDefinition): boolean {
  return plainSearchAccess(tool, false) && !requestsGeminiBuiltIn(request, 'googleSearch')
    && (request.toolChoice == null || request.toolChoice === 'auto')
    && !request.tools?.some((entry) => 'name' in entry && (entry.name === 'web_search' || entry.name === 'web_fetch'))
    && toolDeclarations(request).filter(({ tool: entry }) =>
      declaredToolFamily(entry.type)?.capabilityId === 'tools.web-search').length === 1;
}

// Keep the translated tool in the request at every stage, including
// admission, tool-count checks, credential selection, custody and retries.
// Each deployment must independently authorize this caller and translation.
function admitsTranslatedSearch(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest, own: FidelityAdmission): boolean {
  const tool = request.tools?.find((entry) => entry.type === 'web_search');
  if (tool === undefined || !portableSearch(group, slice, request, tool)) return false;
  return [searchDecision(group, slice, request, false, own), searchDecision(group, slice, request, true, own)].some((decision) =>
    decision !== undefined && PROJECTION_DEGRADATIONS.get(request)?.some((loss) => loss.code === decision.resultContract.reportCode
      && loss.path === TOOL_PROJECTION_PATH && admittedDegradation(own, loss)) === true);
}

// A different provider cannot resume an opaque server tool invocation. Carry
// only completed, visible actions and cited URLs as assistant history. Never
// turn a past search into a tool declaration or another outbound request.
function visibleSearchHistory(item: InputItem): InputItem {
  if (item.type === 'web_search_call') {
    if (item.status !== 'completed' && item.status !== 'failed') throw unsupportedRequestError('Unfinished web search cannot be translated', 'web-search-unsupported');
    const { type, query, queries, url, sources } = item.action;
    const urls = Array.isArray(sources) ? sources.flatMap((source) =>
      typeof source === 'object' && source !== null && 'url' in source && isPublicSearchUrl(source.url) ? [source.url] : []) : [];
    const action = {
      type: typeof type === 'string' ? type : undefined, query: typeof query === 'string' ? query : undefined,
      queries: Array.isArray(queries) ? queries.filter((entry) => typeof entry === 'string') : undefined,
      url: isPublicSearchUrl(url) ? url : undefined, urls,
    };
    return { type: 'message', role: 'assistant', assistantMessageId: item.assistantMessageId, content: `Web search (${item.status}): ${JSON.stringify(action)}` };
  }
  if (item.type !== 'message' || item.role !== 'assistant' || typeof item.content === 'string') return item;
  return { ...item, content: item.content.map((part) => {
    if (part.type !== 'output_text') return part;
    const urls = part.annotations.flatMap((entry) => entry.type === 'url_citation' && isPublicSearchUrl(entry.url) && !part.text.includes(entry.url) ? [entry.url] : []);
    return { ...part, text: [part.text, ...new Set(urls)].join('\n'), annotations: part.annotations.filter((entry) => entry.type !== 'url_citation') };
  }) };
}

function signedSearchRefusal(): CompiledGroupError {
  return new CompiledGroupError(SIGNED_SEARCH_RECOVERY, {
    kind: 'UnsupportedRequest', publicReason: 'web-search-unsupported', publicValues: ['signed-history'],
  });
}

function projectUnsupportedToolFamilies(
  group: CompiledPublicGroup,
  slice: CompiledGroupOperation,
  request: CanonicalResponseRequest,
): {
  readonly request: CanonicalResponseRequest;
  readonly degradations: readonly FidelityDegradation[];
  /** The first caller tool the projection reshaped, which a strict caller is told about. */
  readonly projected?: { readonly index: number; readonly tool: ToolDefinition };
} {
  const declared = request.tools ?? [];
  assertCustomToolAuthority(slice, declared);
  // A target that speaks the public protocol keeps the caller's tools unless
  // its Group declares a reshaping, as one whose upstream lacks a family does.
  const native = sameProtocolTarget(group, slice);
  // The wire determines how to reconstruct a signed prefix. Only the
  // deployment that issued a protected result may receive it on replay.
  const replay = signedSearch(request);
  if (replay && (slice.providerDialectId !== 'anthropic.messages'
    || (Array.isArray(request.input) && request.input.some((item) => foreignSignedReasoningItem(slice, item, false))))) {
    throw signedSearchRefusal();
  }
  if (native && !declaresToolProjection(slice)) return { request, degradations: [] };
  const degradations: FidelityDegradation[] = [];
  let projected: { readonly index: number; readonly tool: ToolDefinition } | undefined;
  const declare = (index: number | undefined, tool: ToolDefinition | undefined, semanticFeatureId: string, feature: string, target: string, reason: string, path = TOOL_PROJECTION_PATH): void => {
    if (index !== undefined && tool !== undefined) projected ??= { index, tool };
    const decision = toolProjectionDecision(slice, semanticFeatureId);
    if (decision === undefined) {
      if (index !== undefined && tool !== undefined) throw unsupportedToolError('Group request has an unadmitted tool family', 'unadmitted-tool', index, tool);
      throw unsupportedRequestError('Group request has unadmitted custom tool history');
    }
    if (degradations.some((entry) => entry.source === feature)) return;
    degradations.push({
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path, ...(path === TOOL_PROJECTION_PATH ? {} : { relatedPaths: [TOOL_PROJECTION_PATH] }),
      feature, action: decision.action, source: feature, target, reason,
    });
  };
  const tools: ToolDefinition[] = [];
  const live = searchDecision(group, slice, request);
  const cached = searchDecision(group, slice, request, true);
  let translatedSearch: typeof live;
  const flattenedNames = new Set<string>();
  declared.forEach((tool, index) => {
    const rule = declaredToolFamily(tool.type)?.crossDialect;
    const semanticFeatureId = typeof rule === 'object' ? rule.semanticFeatureId : undefined;
    if (semanticFeatureId === 'operational.hosted-tool-access') {
      const translateCache = cached !== undefined && plainCachedSearch(request, tool);
      const translation = translateCache ? cached : live !== undefined && portableSearch(group, slice, request, tool) ? live : undefined;
      if (translation !== undefined) {
        const loss: FidelityDegradation = {
          code: translation.resultContract.reportCode as FidelityDegradation['code'], action: translation.action, path: TOOL_PROJECTION_PATH,
          feature: 'hosted web search', source: translateCache ? 'cached_search' : group.group.clientDialectId,
          target: translateCache ? 'live_search' : 'provider_web_search',
          reason: translateCache
            ? 'The provider may query the public web instead of a cache and incur fees. Only available queries and sources can be returned.'
            : 'The provider runs its own web search. Dynamic filtering, rankings, citations and available source details may differ.',
        };
        degradations.push(loss);
        tools.push(translateCache || group.group.clientDialectId === 'openai.responses' ? { type: 'web_search' } : tool);
        translatedSearch = translation;
      } else if (native && group.group.clientDialectId === 'openai.responses') {
        // Same dialect is not a grant. Check the original options and choice
        // against each member's native full or cached-only binding below.
        tools.push(tool);
      } else {
        if (group.group.clientDialectId === 'anthropic.messages' && slice.providerDialectId !== 'anthropic.messages'
          && validAnthropicSearchOptions(tool)?.['max_uses'] !== undefined) {
          throw new CompiledGroupError('Cannot enforce the requested web search limit', {
            kind: 'UnsupportedRequest', publicReason: 'web-search-unsupported', publicTool: { index, type: tool.type }, publicValues: ['max_uses'],
          });
        }
        throw unsupportedToolError(`Group request tool ${index} requires hosted web search`, 'web-search-unsupported', index, tool);
      }
      return;
    }
    if (native && semanticFeatureId !== undefined && toolProjectionDecision(slice, semanticFeatureId) === undefined) {
      tools.push(tool);
      return;
    }
    if (semanticFeatureId === 'operational.tool-namespace') {
      declare(
        index, tool, semanticFeatureId, 'tool namespace', 'name_prefixed_function_tools',
        'The target declares no tool namespace, so each nested tool keeps its identity in a prefixed name.',
      );
      const namespace = 'config' in tool ? tool.config['name'] : undefined;
      const nested = 'config' in tool ? tool.config['tools'] : undefined;
      if (typeof namespace !== 'string' || namespace.length === 0 || !Array.isArray(nested)) {
        throw unsupportedRequestError(`Group request tool ${index} declares an incomplete tool namespace`);
      }
      for (const entry of nested as readonly ToolDefinition[]) {
        if (entry.type !== 'function') {
          throw unsupportedToolError(`Group request tool ${index} nests an unadmitted ${entry.type} tool`, 'unadmitted-nested-tool', index, tool);
        }
        const name = namespacedToolName(namespace, entry.name);
        flattenedNames.add(name);
        tools.push({ ...entry, name });
      }
      return;
    }
    // Only a Group that approves the custom-tool approximation projects one;
    // any other leaves it to the custom round-trip capability check.
    if (semanticFeatureId === 'operational.custom-tool' && customToolApproximated(slice)) {
      declare(
        index, tool, semanticFeatureId, 'custom tool', 'string_input_function_tool',
        'The target has no custom tool, so supported unconstrained or text custom tools use a function tool with one string input; this adaptation does not support custom grammars.',
      );
      tools.push(tool);
      return;
    }
    tools.push(tool);
  });
  // History uses the same custom carrier even when this turn declares no
  // tools. Only the reviewed approximation decision identifies that loss;
  // native custom round trips remain untouched.
  const historyPath = customRoundtripHistoryPath(request);
  if (historyPath !== undefined && customToolApproximated(slice)) {
    declare(
      undefined, undefined, customToolProjectionFeature()!, 'custom tool', 'string_input_function_tool',
      'The target has no custom tool, so supported unconstrained or text custom tools use a function tool with one string input; this adaptation does not support custom grammars.',
      historyPath,
    );
  }
  let input = request.input;
  // Only a cached tool on this turn can trigger the cached-to-live warning.
  const search = translatedSearch ?? live;
  if (replay && Array.isArray(input)) {
    if (translatedSearch === undefined) throw signedSearchRefusal();
    input = input.map((item: InputItem) => {
      if (item.type === 'web_search_call') {
        const restored = restoreSearch(item, request);
        if (!restored) throw signedSearchRefusal();
        return restored;
      }
      if (item.type !== 'message' || item.role !== 'assistant' || typeof item.content === 'string') return item;
      // Public URL annotations have no Messages citation handle. Keep the
      // assistant's text unchanged instead of appending URLs to its prefix.
      return { ...item, content: item.content.map((part) => part.type !== 'output_text' ? part : {
        ...part, annotations: part.annotations.filter((entry) => entry.type !== 'url_citation'),
      }) };
    });
  } else if (search !== undefined && Array.isArray(input) && input.some((item) => item.type === 'web_search_call')) {
    input = input.map(visibleSearchHistory);
    degradations.push({
      code: search.resultContract.reportCode as FidelityDegradation['code'], action: search.action, path: '$.input', relatedPaths: [TOOL_PROJECTION_PATH],
      feature: 'web search history', source: 'web_search_call', target: 'assistant_text',
      reason: 'Only visible search actions and sources are carried forward, without provider state.',
    });
  }
  let replayedNamespaces = false;
  if (!sameProtocolTarget(group, slice) && request.fidelity === 'best_effort' && Array.isArray(input)
    && toolProjectionDecision(slice, 'operational.tool-namespace') !== undefined) {
    const indices = replayedNamespaceDeclarations(input);
    const replayed = new Set(indices);
    if (replayed.size > 0) {
      try {
        assertCompiledOpenAiResponsesNamespacedCustomTools({ ...request, input: input.filter((_item, index) => replayed.has(index)) }, true);
      } catch (error) {
        if (error instanceof FidelityError) throw new FidelityError(error.issues.map((issue) => ({
          ...issue, path: issue.path.replace(/^\$\.input\[(\d+)\]/u, (_match, index: string) => `$.input[${indices[Number(index)]}]`),
        })), 'request', { cause: error });
        throw error;
      }
      declare(
        undefined, undefined, 'operational.tool-namespace', 'replayed tool namespaces', 'name_prefixed_tool_history',
        'The target has no declaration carrier in replayed turns, so historical calls keep prefixed names and only current tools can be called.',
        `$.input[${indices[0]}].tools`,
      );
      input = input.filter((_item, index) => !replayed.has(index));
      replayedNamespaces = true;
    }
  }
  if (degradations.length === 0) return { request, degradations: [] };
  // Two tools of the same name reach the target as one ambiguous declaration,
  // so a flattened name that a sibling tool already holds is refused here
  // rather than dispatched.
  const names = tools.flatMap((tool) => 'name' in tool && typeof tool.name === 'string' ? [tool.name] : []);
  const collision = names.find((name, index) => flattenedNames.has(name) && names.indexOf(name) !== index);
  if (collision !== undefined) {
    throw unsupportedRequestError(`Group request declares tool ${collision} twice once its namespace is flattened`);
  }
  if ((flattenedNames.size > 0 || replayedNamespaces) && Array.isArray(input)) input = input.map(flattenedNamespacedItem);
  const projectedRequest = { ...request, ...(request.tools == null ? {} : { tools }), input };
  if (translatedSearch && request.include?.includes('web_search_call.action.sources')) {
    const include = request.include.filter((entry) => entry !== 'web_search_call.action.sources');
    if (include.length === 0) delete projectedRequest.include;
    else projectedRequest.include = include;
  }
  return { request: projectedRequest, degradations, ...(projected === undefined ? {} : { projected }) };
}

// A client may echo a tool call back in either the flattened name it was given
// or the namespace/name pair it declared. Both name the same target tool, and
// a pair whose name is already flattened is the same name, not a nested one.
function flattenedNamespacedItem(item: InputItem): InputItem {
  if (item.type !== 'function_call' && item.type !== 'function_call_output' && item.type !== 'custom_tool_call') return item;
  if (typeof item.namespace !== 'string' || item.namespace.length === 0) return item;
  const { namespace, ...flattened } = item;
  if (typeof flattened.name !== 'string') return flattened as InputItem;
  const name = flattened.name.startsWith(`${namespace}${NAMESPACED_TOOL_SEPARATOR}`)
    ? flattened.name
    : namespacedToolName(namespace, flattened.name);
  return { ...flattened, name } as InputItem;
}

// Projection-declared drops are keyed by the exact prepared request object so
// they cannot outlive it or be attached to a request the projection never saw.
const PROJECTION_DEGRADATIONS = new WeakMap<object, readonly FidelityDegradation[]>();
const REQUEST_PROJECTION_OMISSIONS = new WeakMap<object, readonly FidelityDegradation[]>();
const ADMITTED_DEGRADATIONS = new WeakMap<object, readonly FidelityDegradation[]>();
// The degradation set a Group request's first admitted attempt reported. A
// retry or fallback goes only to a member that would report the same set, so
// a request's fidelity report never changes between its attempts.
const REQUEST_DEGRADATION_SET = new WeakMap<object, string>();

function degradationSetKey(degradations: readonly FidelityDegradation[]): string {
  return [...new Set(degradations.map(({ code, path, action }) => `${code}\0${path}\0${action}`))].sort().join('\n');
}

function candidateDegradations(request: CanonicalResponseRequest, degradations: readonly FidelityDegradation[]): readonly FidelityDegradation[] {
  return [...(PROJECTION_DEGRADATIONS.get(request) ?? []), ...degradations].filter((entry, index, all) => (
    all.findIndex((candidate) => candidate.code === entry.code && candidate.path === entry.path) === index
  ));
}
// Only owned request copies carry origin. A later drop must not turn a client
// control into omission, and reusing the caller's object starts a fresh call.
const REQUESTED_REASONING = new WeakMap<object, ReturnType<typeof reasoningSettings>>();
const REASONING_CONTROL_ORIGIN = new WeakMap<object, 'client' | 'group-default'>();

// Custody restores history into a new request object, which is still the
// request the projection prepared.
function carryRequestAdmission(from: CanonicalResponseRequest, to: CanonicalResponseRequest): CanonicalResponseRequest {
  carrySearches(from, to);
  const declared = PROJECTION_DEGRADATIONS.get(from);
  if (declared !== undefined && from !== to) PROJECTION_DEGRADATIONS.set(to, declared);
  const projectionOmissions = REQUEST_PROJECTION_OMISSIONS.get(from);
  if (projectionOmissions !== undefined && from !== to) REQUEST_PROJECTION_OMISSIONS.set(to, projectionOmissions);
  const requested = REQUESTED_REASONING.get(from);
  if (requested !== undefined && from !== to) REQUESTED_REASONING.set(to, requested);
  const origin = REASONING_CONTROL_ORIGIN.get(from);
  if (origin !== undefined && from !== to) REASONING_CONTROL_ORIGIN.set(to, origin);
  if (EFFORT_NOT_SET_BY_ROUTER.has(from)) EFFORT_NOT_SET_BY_ROUTER.add(to);
  if (DEFAULTED_FIDELITY.has(from)) DEFAULTED_FIDELITY.add(to);
  const selected = EFFORT_SELECTED_BY_ROUTER.get(from);
  if (selected !== undefined && from !== to) EFFORT_SELECTED_BY_ROUTER.set(to, selected);
  // A copy keeping the Group's default summary, such as Core's per-route request, is still judged without it.
  const summaryBase = DEFAULT_SUMMARY_BASE.get(from);
  if (summaryBase !== undefined && from !== to && to.reasoning?.summary === from.reasoning?.summary) DEFAULT_SUMMARY_BASE.set(to, summaryBase);
  return to;
}

function admittedDegradation(admission: FidelityAdmission, degradation: FidelityDegradation): boolean {
  return admission.degradationDecisions.some((candidate) => (
    candidate.resultContract.reportCode === degradation.code
    && candidate.action === degradation.action
    && (candidate.when.canonicalPath === degradation.path || degradation.relatedPaths?.includes(candidate.when.canonicalPath) === true)
  ));
}

// A degradation the caller's policy or the Group does not admit is refused,
// naming each lost path and the degradation that would have lost it.
function degradationRefusal(degradations: readonly FidelityDegradation[]): FidelityError {
  return new FidelityError(
    degradations.map(({ code, path, feature, reason }) => ({ code, path, feature, reason, fidelity: 'unsupported' as const })),
    'request',
  );
}

// The mode is the Group's; the degradations are judged by whichever admission
// serves them: the serving member's own, or the Group's union before one is chosen.
function assertFidelity(group: CompiledPublicGroup, decision: FidelityDecision, serving: FidelityAdmission = singleWireOperation(group.group).fidelityAdmission): void {
  const admission = singleWireOperation(group.group).fidelityAdmission;
  if (!admission.requestModes.includes(decision.policy)) {
    throw unsupportedRequestError(`Group ${group.group.groupId} received an unadmitted fidelity policy`);
  }
  if (decision.policy === 'strict' && decision.degradations.length !== 0) throw degradationRefusal(decision.degradations);
  const unadmitted = decision.degradations.filter((degradation) => !admittedDegradation(serving, degradation));
  if (unadmitted.length > 0) throw degradationRefusal(unadmitted);
}

/**
 * The caller's admission is its answer for the whole call, not a failure
 * another candidate could serve. Core already rethrows an admission error
 * unchanged rather than failing over; the marker also keeps Group fallback and
 * the ModelGroup walk from classifying a provider-shaped veto as one, and each
 * public entry unwraps it.
 */
async function callerAdmitted(
  group: CompiledPublicGroup,
  decision: FidelityDecision,
  admit: NonNullable<CompiledExecutionContext['admitFidelity']>,
): Promise<FidelityDecision> {
  // The caller gets its own copy, so editing it cannot change the decision a
  // returned one is checked against, or the one dispatched when it returns nothing.
  const offered = structuredClone(decision);
  try {
    const returned = await admit(offered);
    if (returned === undefined || returned === null) return decision;
    const admitted = returnedDecision(decision, returned);
    assertFidelity(group, admitted);
    return admitted;
  } catch (error) {
    throw new FidelityAdmissionVeto(error);
  }
}

// A returned decision may only raise the policy; what is lost stays as
// admitted. Losses compare as values, so a restated decision may order its
// members differently.
function returnedDecision(selected: FidelityDecision, returned: FidelityDecision): FidelityDecision {
  const losses = (decision: FidelityDecision): string | undefined => {
    try {
      const { providerProfileId, fidelity, degradations, issues } = decision;
      return canonicalJson(JSON.parse(JSON.stringify({ providerProfileId, fidelity, degradations, issues: issues ?? [] })) as JsonValue);
    } catch {
      return undefined;
    }
  };
  const policy = typeof returned === 'object' ? returned.policy : undefined;
  const expected = losses(selected);
  if ((policy !== selected.policy && policy !== 'strict') || expected === undefined || losses(returned) !== expected) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'admitFidelity may accept the fidelity decision or raise its policy to strict, but returned a different decision',
    });
  }
  return policy === selected.policy ? selected : { ...selected, policy: 'strict' };
}

/** A call's own error once it leaves the Engine: a caller's veto, as the caller raised it. */
function callerError(error: unknown): unknown {
  return error instanceof FidelityAdmissionVeto ? error.vetoed : error;
}

async function callerErrors<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    throw callerError(error);
  }
}

async function* callerStreamErrors<T>(events: AsyncGenerator<T, void, void>): AsyncGenerator<T, void, void> {
  try {
    yield* events;
  } catch (error) {
    throw callerError(error);
  }
}

function decisionWithProjectionDrops(
  request: CanonicalResponseRequest,
  decision: FidelityDecision,
): FidelityDecision {
  const declared = PROJECTION_DEGRADATIONS.get(request);
  if (declared === undefined || declared.length === 0) return decision;
  const merged = [...declared, ...decision.degradations].filter((entry, index, all) => (
    all.findIndex((candidate) => candidate.code === entry.code && candidate.path === entry.path) === index
  ));
  return { ...decision, fidelity: 'lossy_transform', degradations: merged };
}

/**
 * A public projection owns its terminal vocabulary. On a cross-dialect Group,
 * native termination tokens are not public provenance and must not be handed
 * to the public codec. The sealed projection/member tuple, rather than a
 * provider name, is the authority for this projection.
 */
function projectPublicTermination<Value extends ModelInvocationResult | ModelStreamEvent>(
  root: CompiledPublicGroup,
  serving: CompiledPublicGroup,
  value: Value,
): Value {
  if (singleWireOperation(serving.group).providerDialectId === root.group.projectionContract.clientDialectId) return value;
  const clear = <Response extends { readonly termination?: { readonly nativeReason?: string | null } | null }>(response: Response): Response => (
    response.termination?.nativeReason === undefined
      ? response
      : (() => {
        const { nativeReason: _nativeReason, ...termination } = response.termination;
        return { ...response, termination };
      })()
  );
  if ('responses' in value) return { ...value, responses: value.responses.map(clear) } as Value;
  if (value.event.type === 'response.completed' || value.event.type === 'response.incomplete') {
    return { ...value, event: { ...value.event, response: clear(value.event.response) } } as Value;
  }
  return value;
}

/** A candidate's execution inside the ModelGroup that selected it. */
interface NamedFallbackPlan {
  readonly kind: 'named' | 'default' | 'credit';
  readonly capability: object;
  readonly association: { readonly clientDialectId: string; readonly requestContractId: string };
  readonly targets: readonly CompiledAnthropicFallbackTarget[];
  readonly members: readonly NativeFallbackMemberPlan[];
  readonly targetGroups: ReadonlyMap<CompiledAdapterBinding, CompiledPublicGroup>;
  /** Members passed over because they do not offer the fallback the request uses. */
  readonly passedOver?: ReadonlySet<CompiledAdapterBinding>;
}

interface ModelGroupSelectionState {
  readonly strategy: CompiledServingSelection['strategy'];
  readonly positions: ReadonlyMap<CompiledPublicGroup, number>;
  readonly keys: ReadonlyMap<CompiledPublicGroup, StrategyTreeSelectionKeys>;
  readonly attempts: Array<CompiledServingSelection['attempts'][number]>;
}

interface ModelGroupScope {
  readonly handle: CompiledPublicModelGroup;
  /** The configuration that admitted the handle: it owns the router's continuation, receipts and candidate set. */
  readonly router: CompiledGroupConfiguration;
  /** Trusted request authority before any candidate-local authored layer is appended. */
  readonly credentialContext: CredentialContext;
  readonly selection?: { readonly state: ModelGroupSelectionState; readonly candidate: CompiledPublicGroup };
  readonly budget: RequestAttemptBudget;
  /** The candidate's request as ModelGroup admission prepared it. */
  readonly preparedRequest: CanonicalResponseRequest;
  readonly namedFallbackPlan?: NamedFallbackPlan;
  /** The deployment of the latest native attempt, for closed failure classification. */
  lastDeployment?: CompiledDeployment;
  /** A stream committed public output, so the walk may not move to another model. */
  committed: boolean;
}

interface ModelGroupPlan {
  readonly selection: ModelGroupSelectionState;
  readonly approved: ApprovedModelGroup;
  readonly budget: RequestAttemptBudget;
  /** A continuation pins one candidate: no ranking or cross-model move. */
  readonly pinned: boolean;
  readonly admitted: readonly {
    readonly context: CompiledExecutionContext;
    readonly candidate: CompiledPublicGroup;
    readonly request: CanonicalResponseRequest;
    readonly prepared: CanonicalResponseRequest;
    readonly namedFallbackPlan?: NamedFallbackPlan;
  }[];
}

/** The provider limits a router adds for one member: its own, its strategy's selections and the member's. */
export function modelGroupProviderLayers(modelGroup: CompiledModelGroup, member: CompiledModelGroup['models'][number] | undefined): readonly ProviderConfinementLayer[] {
  const source = `router ${modelGroup.publicModelId} provider limit`;
  const layers: ProviderConfinementLayer[] = [];
  if (modelGroup.providers !== undefined) layers.push({ source, providers: modelGroup.providers });
  for (const providers of strategyTreeProviderSelections(modelGroup.modelGroupStrategy)) layers.push({ source, providers });
  if (member?.providers !== undefined) layers.push({ source: `${source}, member ${member.modelId}`, providers: member.providers });
  return layers;
}

function modelGroupProviderContext<Context extends CredentialContext>(modelGroup: CompiledModelGroup, candidate: CompiledPublicGroup, context: Context): Context {
  const layers = modelGroupProviderLayers(modelGroup, modelGroup.models.find((member) => member.modelId === candidate.group.canonicalModelId));
  return layers.length === 0 ? context : { ...context, providerConfinement: Object.freeze([...(context.providerConfinement ?? []), ...layers]) };
}

function affinityRefusal(
  code: 'router.continuation.affinity_missing' | 'router.continuation.affinity_conflict' | 'router.continuation.affinity_unavailable',
  path: string,
  reason: string,
  relatedPaths: readonly string[] = [],
): FidelityError {
  const issue: FidelityIssue = {
    code, path, feature: 'provider continuation affinity', fidelity: 'unsupported', reason,
    ...(relatedPaths.length === 0 ? {} : { relatedPaths }),
  };
  return new FidelityError([issue], 'request');
}

function sameLeaseTarget(left: ProviderContinuationLease['target'], right: ProviderContinuationLease['target']): boolean {
  return left.provider === right.provider && left.model === right.model && left.continuationDomain === right.continuationDomain;
}

function indexCompiledGroups(groups: readonly CompiledPublicGroup[], modelGroups: readonly CompiledPublicModelGroup[]): Pick<CompiledGroupCompilation, 'byAddress' | 'byId'> {
  const byAddress = new Map<string, CompiledPublicTarget>();
  const byId = new Map<string, CompiledPublicGroup>();
  for (const group of groups) {
    const key = addressKey(groupAddress(group.tenantId, group.group));
    const addressable = group.group.addressable !== false;
    if ((addressable && byAddress.has(key)) || byId.has(group.group.groupId)) {
      throw new CompiledGroupError(`ambiguous compiled public Group ${group.group.groupId}`);
    }
    if (addressable) byAddress.set(key, group);
    byId.set(group.group.groupId, group);
  }
  for (const group of groups) {
    for (const route of addressedGroupRoutes(group.group.routing)) {
      const target = byId.get(route.groupId);
      if (
        target === undefined || target.group.addressable !== false || target.tenantId !== group.tenantId
        || addressKey(groupAddress(target.tenantId, target.group)) !== addressKey(groupAddress(group.tenantId, group.group))
        || canonicalStringify(target.group.projectionContract) !== canonicalStringify(group.group.projectionContract)
      ) throw new CompiledGroupError(`Group ${group.group.groupId} has a capability route outside its address`);
    }
  }
  for (const modelGroup of modelGroups) {
    const key = addressKey(modelGroup);
    if (byAddress.has(key) || byId.has(modelGroup.modelGroupId)) {
      throw new CompiledGroupError(`ambiguous compiled public ModelGroup ${modelGroup.modelGroupId}`);
    }
    byAddress.set(key, modelGroup);
  }
  return { byAddress, byId };
}

/**
 * Owns the compiled public address map and every fallback attempt. A failed
 * replacement is built off to the side, so its prior admitted state remains
 * usable. Legacy `ModelListEntry` configuration never enters this type.
 */
export class CompiledGroupConfiguration {
  readonly #identity: CompiledConfigurationIdentity;
  readonly #byAddress: ReadonlyMap<string, CompiledPublicTarget>;
  readonly #byId: ReadonlyMap<string, CompiledPublicGroup>;
  readonly #modelGroups: readonly CompiledPublicModelGroup[];
  readonly #unavailableRouters: ReadonlyMap<string, string> | undefined;
  readonly #unleasedResults = new WeakSet<ModelInvocationResult>();
  readonly #ports: CompiledEnginePorts;
  readonly #namedResults = new WeakMap<ModelInvocationResult, NamedFallbackObservationSession>();
  /** The number of calls that have taken a `rotate` turn in each pool, least recently used first. */
  readonly #rotateCursors = new Map<string, number>();
  /** Each foreign router candidate's owning configuration, which serves it. */
  readonly #owners: ReadonlyMap<CompiledPublicGroup, CompiledGroupConfiguration>;
  readonly #foreignTenants: ReadonlyMap<string, CompiledGroupConfiguration>;

  readonly #unplaced: readonly CompiledUnplacedForeignMembers[];

  private constructor(compilation: CompiledGroupCompilation, ports: CompiledEnginePorts, owners: ReadonlyMap<CompiledPublicGroup, CompiledGroupConfiguration> = new Map(), unplaced: readonly CompiledUnplacedForeignMembers[] = []) {
    this.#owners = owners;
    this.#unplaced = unplaced;
    this.#foreignTenants = new Map([...owners].map(([group, owner]) => [group.tenantId, owner]));
    const { identity, modelGroups, byAddress, byId } = compilation;
    this.#identity = identity;
    this.#byAddress = byAddress;
    this.#byId = byId;
    this.#modelGroups = modelGroups;
    this.#unavailableRouters = compilation.unavailableRouters;
    this.#ports = snapshotPorts(ports);
  }

  static compile(input: unknown, options: CompileCompiledGroupsOptions, ports: CompiledEnginePorts, foreign?: CompiledForeignMembers): CompiledGroupConfiguration {
    const plan = matchingAdmittedPlan(input, options);
    if (plan !== undefined) return CompiledGroupConfiguration.fromAdmittedPlan(plan, ports, foreign);
    const spliced = CompiledGroupConfiguration.#withForeign(compileGroups(input, options), options, foreign);
    return new CompiledGroupConfiguration(spliced.compilation, ports, spliced.owners, spliced.unplaced);
  }

  static fromAdmittedPlan(plan: AdmittedCompiledGroupPlan, ports: CompiledEnginePorts, foreign?: CompiledForeignMembers): CompiledGroupConfiguration {
    const admitted = ADMITTED_PLANS.get(plan);
    if (admitted === undefined) throw new CompiledGroupError('compiled admission plan was not built by this engine');
    if (foreign === undefined) return new CompiledGroupConfiguration(admitted.compilation, ports);
    const spliced = CompiledGroupConfiguration.#withForeign(admitted.compilation, plan.createComposition(), foreign);
    return new CompiledGroupConfiguration(spliced.compilation, ports, spliced.owners, spliced.unplaced);
  }

  /**
   * Re-admit the authored routers the host offers foreign members, with each
   * member spliced in at its authored place. A member the owner cannot serve
   * is left out with its reason; the rest of the router is unaffected.
   */
  static #withForeign(compilation: CompiledGroupCompilation, options: CompileCompiledGroupsOptions, foreign: CompiledForeignMembers | undefined): {
    readonly compilation: CompiledGroupCompilation;
    readonly owners: ReadonlyMap<CompiledPublicGroup, CompiledGroupConfiguration>;
    readonly unplaced: readonly CompiledUnplacedForeignMembers[];
  } {
    const owners = new Map<CompiledPublicGroup, CompiledGroupConfiguration>();
    const unplaced: CompiledUnplacedForeignMembers[] = [];
    if (foreign === undefined || foreign.routers.length === 0) return { compilation, owners, unplaced };
    const owner = foreign.owner === undefined ? undefined : ENGINE_CONFIGURATIONS.get(foreign.owner)?.();
    if (foreign.owner !== undefined && owner === undefined) throw new CompiledGroupError('foreign members name an engine this module did not build');
    if (owner !== undefined && owner.#identity.tenantId === compilation.identity.tenantId) throw new CompiledGroupError('foreign members must come from another tenant');
    const registry = options.modelGroupStrategies;
    if (registry === undefined) throw new CompiledGroupError('foreign members need the trusted ModelGroup strategies');
    const rows = new Map((compilation.input.modelGroups ?? []).map((row) => [row.modelGroupId, row]));
    const replaced = new Map<CompiledPublicModelGroup, CompiledPublicModelGroup>();
    for (const router of foreign.routers) {
      // Members the host offers a router this configuration cannot re-admit with them are all left out, and say why.
      const unplace = () => unplaced.push(Object.freeze({ modelGroupId: router.modelGroupId, clientDialectId: router.clientDialectId,
        foreignMembers: Object.freeze(router.members.map((member) => Object.freeze({ publicModelId: member.publicModelId, available: false, reason: 'router-unavailable' }))) }));
      const row = rows.get(router.modelGroupId);
      const handle = compilation.modelGroups.find((entry) => entry.modelGroupId === router.modelGroupId && entry.clientDialectId === router.clientDialectId);
      const dialect = row?.clientDialects.find((entry) => entry.clientDialectId === router.clientDialectId);
      // Installed routers are reviewed catalogue authority, so only a router the configuration authors takes foreign members.
      if (row === undefined || handle === undefined || dialect === undefined || DETACHED_ROUTER_AUTHORITY.has(handle) || replaced.has(handle)) {
        unplace();
        continue;
      }
      type Member = (typeof router.members)[number];
      const reasons = new Map<Member, string>();
      const accepted: { readonly member: Member; readonly group: CompiledPublicGroup }[] = [];
      for (const member of [...router.members].sort((left, right) => left.position - right.position)) {
        const target = owner === undefined ? undefined : owner.#byAddress.get(addressKey({ tenantId: owner.#identity.tenantId, clientDialectId: router.clientDialectId, publicModelId: member.publicModelId }));
        const modelGroup = target instanceof CompiledPublicModelGroup ? APPROVED_MODEL_GROUPS.get(target) : undefined;
        const targets = target instanceof CompiledPublicGroup ? [target] : modelGroup !== undefined && operatorRoute(modelGroup.modelGroup) ? modelGroup.candidates : [];
        let reason = member.unavailableReason;
        if (reason === undefined) {
          if (owner === undefined) reason = 'owner-unavailable';
          else if (targets.length === 0) reason = 'not-found';
          else if (targets.every((entry) => !entry.group.enabled)) reason = 'disabled';
          // Candidates are found by model and Group id, so neither may repeat.
          else if (targets.some((entry) => compilation.byId.has(entry.group.groupId) || row.models.some((rowMember) => rowMember.modelId === entry.group.canonicalModelId)
            || accepted.some(({ group }) => group === entry || group.group.canonicalModelId === entry.group.canonicalModelId))) reason = 'ambiguous-member';
        }
        if (reason !== undefined) reasons.set(member, reason);
        else for (const group of targets) if (group.group.enabled) accepted.push({ member, group });
      }
      const models = [...row.models];
      const candidates = [...dialect.candidates];
      const placed = new Set<Member>();
      let expanded = 0;
      for (const { member, group } of accepted) {
        const modelId = group.group.canonicalModelId;
        // A skipped member before this one holds no place.
        if (placed.has(member)) expanded += 1;
        placed.add(member);
        const position = member.position - [...reasons.keys()].filter((skipped) => skipped.position < member.position).length + expanded;
        models.splice(Math.min(position, models.length), 0, { modelId, deploymentGroups: [{ clientDialectId: router.clientDialectId, groupId: group.group.groupId }] });
        candidates.splice(Math.min(position, candidates.length), 0, { modelId, groupId: group.group.groupId });
      }
      const groupsById = new Map<string, CompiledPublicGroup>([...compilation.byId, ...accepted.map(({ group }) => [group.group.groupId, group] as const)]);
      const capacity = candidates.reduce((sum, candidate) => sum + (groupsById.get(candidate.groupId)?.group.totalNativeAttemptCeiling ?? 0), 0);
      const windows = accepted.map(({ group }) => groupContextWindowTokens(group));
      const { contextWindowTokens: window, ...shared } = dialect;
      // The sealed budget counts no foreign member, so only the ones accepted here add to it.
      const budget = Math.min(row.maxRequestNativeAttempts + accepted.length, router.maxRequestNativeAttempts ?? Number.MAX_SAFE_INTEGER);
      const spliced: CompiledModelGroup = {
        ...row, models,
        maxRequestNativeAttempts: Math.max(1, Math.min(budget, capacity, row.modelGroupStrategy.maximumNativeAttempts)),
        clientDialects: [{
          ...shared, candidates, totalNativeAttemptCeiling: capacity,
          capabilities: dialect.capabilities.filter((capability) => accepted.every(({ group }) => group.group.capabilities.includes(capability))),
          ...(window !== undefined && windows.every((entry) => entry !== undefined) ? { contextWindowTokens: Math.min(window, ...windows.filter((entry) => entry !== undefined)) } : {}),
        }],
      };
      // A router pinned to its owner's members goes stale when the owner's authority changes.
      const authorityDigest = owner === undefined || accepted.length === 0 ? undefined : `${compilation.input.contentDigest}+${owner.#identity.configurationContentDigest}`;
      const readmit = (candidate: CompiledModelGroup, groups: ReadonlyMap<string, CompiledPublicGroup>, foreignGroups?: ReadonlySet<CompiledPublicGroup>, digest?: string) => {
        try { return approveModelGroupRows([candidate], compilation.input, groups, registry, options.modelMetadata, undefined, foreignGroups, digest)[0]; }
        catch (error) { if (error instanceof CompiledGroupError) return undefined; throw error; }
      };
      let next = readmit(spliced, groupsById, new Set(accepted.map(({ group }) => group)), authorityDigest);
      if (next === undefined && accepted.length > 0) {
        // A router that cannot take these members serves without them, and says why.
        for (const { member } of accepted.splice(0)) reasons.set(member, 'incompatible-member');
        next = readmit({ ...row, clientDialects: [dialect] }, compilation.byId);
      }
      const approved = next === undefined ? undefined : APPROVED_MODEL_GROUPS.get(next);
      if (next === undefined || approved === undefined) {
        // The router keeps the handle it was admitted with.
        unplace();
        continue;
      }
      for (const { group } of accepted) if (owner !== undefined) owners.set(group, owner);
      const foreignMembers = router.members.map((member): CompiledForeignMemberStatus => {
        const admitted = accepted.find((entry) => entry.member === member && approved.candidates.includes(entry.group))?.group;
        if (admitted !== undefined) return Object.freeze({ publicModelId: member.publicModelId, groupId: admitted.group.groupId, available: true });
        const group = accepted.find((entry) => entry.member === member)?.group;
        if (group === undefined) return Object.freeze({ publicModelId: member.publicModelId, available: false, reason: reasons.get(member) ?? 'not-ranked' });
        const excluded = approved.selection.explanation.members.find((entry) => entry.model === group.group.canonicalModelId);
        return Object.freeze({ publicModelId: member.publicModelId, groupId: group.group.groupId, available: false,
          reason: excluded?.outcome === 'excluded' ? `strategy-${excluded.reason}` : 'not-ranked' });
      });
      FOREIGN_MEMBERS.set(next, Object.freeze({ foreignMembers: Object.freeze(foreignMembers), foreignCandidates: Object.freeze(accepted.map(({ group }) => groupRoute(group, singleWireOperation(group.group)))) }));
      replaced.set(handle, next);
    }
    const modelGroups = Object.freeze(compilation.modelGroups.map((handle) => replaced.get(handle) ?? handle));
    return { compilation: Object.freeze({ ...compilation, modelGroups, ...indexCompiledGroups(compilation.groups, modelGroups) }), owners, unplaced: Object.freeze(unplaced) };
  }

  /** The configuration that serves a router candidate: its owner's for a foreign one. */
  #own(candidate: CompiledPublicGroup): CompiledGroupConfiguration {
    return this.#owners.get(candidate) ?? this;
  }

  #foreignOwner(tenantId: string): CompiledGroupConfiguration | undefined {
    return tenantId === this.#identity.tenantId ? undefined : this.#foreignTenants.get(tenantId);
  }

  #candidateGroup(groupId: string): CompiledPublicGroup | undefined {
    return this.#byId.get(groupId) ?? [...this.#owners.keys()].find((group) => group.group.groupId === groupId);
  }

  /** Read-only identity of the exact sealed root admitted by this configuration. */
  configurationIdentity(): CompiledConfigurationIdentity { return this.#identity; }

  unplacedForeignMembers(): readonly CompiledUnplacedForeignMembers[] { return this.#unplaced; }

  unavailableRouter(address: Parameters<typeof addressKey>[0]): string | undefined { return this.#unavailableRouters?.get(addressKey(address)); }

  /** The target at `address`; given the request, the Group that would serve it (see `#routed`). */
  resolve(address: CompiledPublicAddress, request?: CanonicalResponseRequest, scope?: CompiledDiscoveryContext): CompiledPublicTarget {
    const target = this.#byAddress.get(addressKey(address));
    if (target === undefined) throw new CompiledModelUnavailableError('public address is missing, stale, or does not match this dialect');
    if (target instanceof CompiledPublicModelGroup) {
      if (!target.enabled) throw new CompiledModelUnavailableError(`ModelGroup ${target.modelGroupId} is disabled`);
      return target;
    }
    if (!target.group.enabled) throw new CompiledModelUnavailableError(`Group ${target.group.groupId} is disabled`);
    if (request === undefined) return target;
    this.#assertSearchOrigin([target], request, scope ?? {});
    return this.#routed(this.#availableTransport(target, scope, request), request);
  }

  /**
   * The Group that serves a request addressed to `group`. A request needing an
   * input no member of `group` reads, such as a PDF on a Chat Completions
   * route, goes to the Group its capability route names: the same model on
   * the same interface, through a native API that reads it. Any other request,
   * and one whose route is disabled, stays with `group`, which then refuses
   * what it cannot read. `group` is admitted first, so a stale or disabled
   * handle cannot reach its route.
   */
  #routed(group: CompiledPublicGroup, request: CanonicalResponseRequest): CompiledPublicGroup {
    const source = this.#admitted(group);
    const routes = source.group.routing.capabilityRoutes;
    if (routes === undefined) return source;
    for (const [capabilityId] of refusingRequestCapabilities(request, singleWireOperation(source.group).providerDialectId)) {
      if (source.group.capabilities.includes(capabilityId)) continue;
      const route = routes.find((candidate) => candidate.capabilityId === capabilityId);
      const target = route === undefined ? undefined : this.#byId.get(route.groupId);
      if (target !== undefined && target.group.enabled) return target;
    }
    return source;
  }

  /** Select a transport before a first dispatch. An upstream error never changes the Group. */
  #availableTransport(source: CompiledPublicGroup, context?: CredentialContext, request?: CanonicalResponseRequest): CompiledPublicGroup {
    const id = source.group.routing.whenUnavailableGroupId;
    if (id === undefined) return source;
    const alternate = this.#byId.get(id);
    if (!alternate?.group.enabled) return source;
    const ready = (group: CompiledPublicGroup, members = this.#approval(group).members) =>
      members.some(({ binding: { deployment } }) => this.#discoverable(context, group.tenantId, deployment));
    if (!ready(source)) return ready(alternate) ? alternate : source;
    if (request === undefined || (!requestedRegistryCapability(request, 'tools.web-search') && !requestsGeminiBuiltIn(request, 'googleSearch'))) return source;
    // A key on a search-incapable transport must not hide another transport
    // of the same named model. Retain the first that admits the whole turn,
    // including the caller's fidelity policy, and keep its refusal if neither can.
    const canServe = (group: CompiledPublicGroup) => {
      try {
        return ready(group, this.#capableMembers(group, this.#preparedRequest(group, request)));
      } catch (error) {
        if (!admissionRefusal(error)) throw error;
        return false;
      }
    };
    return !canServe(this.#routed(source, request)) && canServe(alternate) ? alternate : source;
  }

  async #servingTransport(handle: CompiledPublicGroup, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<CompiledPublicGroup> {
    const source = this.#admitted(handle);
    this.#assertSearchOrigin([source], request, context);
    const alternate = source.group.routing.whenUnavailableGroupId;
    if (alternate === undefined) return this.#routed(source, request);
    // Stored turns and public tool calls retain the transport that issued them, even if another key becomes ready.
    const storage = context.publicToolReplayStorage;
    const custody = storage !== undefined && hasPublicToolReplayHandles(request.input)
      ? await publicToolReplayRecordAuthority(context.ownerKey, request.input, storage.store, this.#ports.now ?? storage.now)
      : undefined;
    const pin = context.requiredServingReceipt?.root.groupId ?? custody?.groupId;
    if (pin !== undefined) {
      if ((custody !== undefined && (custody.modelGroupId !== undefined || custody.groupId !== pin))
        || (pin !== source.group.groupId && pin !== alternate)) throw new ResponseContinuationKeyError('Stored turn belongs to another Group.');
      // Receipt validation and custody restoration check the full authority and credential on that transport.
      return this.#admitted(this.#byId.get(pin)!);
    }
    return this.#routed(this.#availableTransport(source, context, request), request);
  }

  #prepareMemberRequest(group: CompiledPublicGroup, member: CompiledGroupMember, request: CanonicalResponseRequest, purpose: 'execute' | 'count' = 'execute'): CanonicalResponseRequest {
    const { deployment } = member.binding;
    if (exceedsDeploymentOutputMaximum(request, deployment)) {
      throw new FidelityError([{ path: '$.maxOutputTokens', feature: 'Requested output exceeds the deployment maximum', fidelity: 'unsupported' }], 'request');
    }
    const approved = this.#approval(group);
    const operation = deployment.operations.find((candidate) => candidate.operationId === singleWireOperation(group.group).operationId);
    if (operation === undefined) throw new CompiledGroupError('admitted member operation is missing');
    const own = memberAdmissionFor(request, operation, group.group.projectionContract.fidelityCeiling);
    const rankedEffort = EFFORT_SELECTED_BY_ROUTER.get(request);
    if (rankedEffort !== undefined && !deploymentEfforts(approved, singleWireOperation(group.group), deployment, operation).includes(rankedEffort)) {
      throw new CompiledGroupError('Deployment cannot send the effort used to rank this model', {
        kind: 'UnsupportedRequest', publicReason: 'reasoning-effort-value-unadmitted',
      });
    }
    if (purpose === 'execute' && operation.providerDialectId === 'anthropic.messages'
      && request.maxOutputTokens == null && deployment.limits.maxOutputTokens === undefined
      && approvedProviderHosted(member.binding) && !approvedHasOutputTokenDefault(member.binding)) {
      try {
        resolveAnthropicMaxOutputTokens({ model: deployment.wireModelId ?? deployment.upstreamModelId });
      } catch (error) {
        if (!(error instanceof ConfigurationError)) throw error;
        throw new CompiledFidelityRefusal([{ path: '$.maxOutputTokens', feature: 'Messages requires an output limit', fidelity: 'unsupported' }], 'output-limit-required');
      }
    }
    const bindings = operation.effectiveBehaviorBindings.filter((binding) => singleWireOperation(group.group).effectiveBehaviorBindings.some((ceiling) => ceiling.behaviorContractId === binding.behaviorContractId));
    if (Array.isArray(request.input) && request.input.some((item: InputItem) => item.type === 'web_search_call'
      && item.extensions?.['anthropic.messages'] !== undefined
      && (operation.providerDialectId !== 'anthropic.messages' || (item.extensions['anthropic.messages']['deployment'] ?? member.deploymentId) !== member.deploymentId))) {
      throw signedSearchRefusal();
    }
    const admission = assertRequestBehavior(group, singleWireOperation(group.group), approved, member, request, bindings);
    if (nativeRequestPreservationCapability(request) !== undefined && (admission.dropped.length > 0 || admission.effortPinned !== undefined || admission.budgetLeveled !== undefined || admission.seedOmitted !== undefined)) throw unsupportedRequestError('member transformation cannot preserve the native request');
    const defaulted = withMemberDefaultEffort(group, singleWireOperation(group.group), member, request);
    const dropped = dropUnboundControls(singleWireOperation(group.group), defaulted, admission.dropped);
    const pinned = admission.effortPinned === undefined ? dropped.request : { ...dropped.request, reasoning: { ...dropped.request.reasoning, effort: 'none' as const } };
    const leveled = admission.budgetLeveled === undefined ? pinned : withBudgetAsLevel(pinned, admission.budgetLeveled.effort);
    const prepared = admission.seedOmitted === undefined ? leveled : withoutSeed(leveled);
    const losses = [
      ...dropped.degradations, ...admission.approximated,
      ...(admission.effortPinned === undefined ? [] : [admission.effortPinned]),
      ...(admission.budgetLeveled === undefined ? [] : [admission.budgetLeveled.loss]),
      ...(admission.seedOmitted === undefined ? [] : [admission.seedOmitted]),
    ];
    // A member serves only what it admits itself, the projection's
    // degradations included: a strict member is skipped for a request that
    // needs any, and a best-effort member for one it did not approve.
    const unowned = [...(PROJECTION_DEGRADATIONS.get(request) ?? []), ...losses].filter((loss) => !admittedDegradation(own, loss));
    if (unowned.length > 0) throw degradationRefusal(unowned);
    // Keep candidate disclosures on the effective object, never on a shared input.
    const effective = carryRequestAdmission(defaulted, losses.length === 0 ? prepared : { ...prepared });
    approvedCompiledRequestGuard(member.binding, operation.operationId)(effective);
    const declared = PROJECTION_DEGRADATIONS.get(request) ?? [];
    if (losses.length + declared.length > 0) PROJECTION_DEGRADATIONS.set(effective, Object.freeze([...declared, ...losses]));
    return withMemberDefaultSummary(group, approved, operation, effective);
  }

  #memberAdmits(group: CompiledPublicGroup, member: CompiledGroupMember, request: CanonicalResponseRequest, admitted?: readonly FidelityDegradation[]): boolean {
    if (exceedsDeploymentOutputMaximum(request, member.binding.deployment)) return false;
    const approved = this.#approval(group);
    const operation = member.binding.deployment.operations.find((candidate) => candidate.operationId === singleWireOperation(group.group).operationId);
    if (operation === undefined) throw new CompiledGroupError('admitted member operation is missing');
    const base = DEFAULT_SUMMARY_BASE.get(request) ?? request;
    try {
      if (withMemberDefaultEffort(group, singleWireOperation(group.group), member, base) !== base) return false;
      const admission = assertRequestBehavior(group, singleWireOperation(group.group), approved, member, base, operation.effectiveBehaviorBindings.filter((binding) => singleWireOperation(group.group).effectiveBehaviorBindings.some((ceiling) => ceiling.behaviorContractId === binding.behaviorContractId)));
      const disclosed = admitted ?? PROJECTION_DEGRADATIONS.get(request) ?? [];
      // Disclosure coalesces losses at their report-code/path identity. A
      // reviewed pin and its resulting control share that same loss.
      if (admission.approximated.some((loss) => !disclosed.some((entry) => entry.code === loss.code && entry.path === loss.path && entry.action === loss.action))) return false;
      // This is an effective-input check, not permission to silently perform a
      // new member-specific transformation after public preparation.
      return admission.dropped.length === 0 && admission.effortPinned === undefined && admission.budgetLeveled === undefined && admission.seedOmitted === undefined;
    } catch (error) {
      if (!admissionRefusal(error)) throw error;
      return false;
    }
  }

  #capableMembers(group: CompiledPublicGroup, request: CanonicalResponseRequest, pinnedDeploymentId?: string, admission?: CredentialContext, purpose: 'execute' | 'count' = 'execute'): readonly CompiledGroupMember[] {
    let firstRefusal: unknown;
    const refusedSearch: { member: CompiledGroupMember; error: CompiledGroupError }[] = [];
    const required = refusingRequestCapabilities(request, singleWireOperation(group.group).providerDialectId);
    const references = requestedFileReferences(request);
    const capable = this.#approval(group).members.filter((member) => {
      if (pinnedDeploymentId !== undefined && member.deploymentId !== pinnedDeploymentId) return false;
      const refused = this.#memberRefusal(group, member, request, required, references, purpose);
      if (refused === undefined) return true;
      if (searchRefusal(refused.error)) refusedSearch.push({ member, error: refused.error });
      if (refused.surfaces) firstRefusal ??= refused.error;
      return false;
    });
    // Only initial admission surfaces semantic refusals. A later fallback probe
    // must not replace the actual upstream failure that caused the walk.
    if (admission !== undefined && capable.length === 0 && firstRefusal !== undefined) throw firstRefusal;
    // A credential on an incompatible member and a search grant on a
    // different, unavailable one do not jointly make this Group usable.
    if (admission !== undefined && refusedSearch.length > 0) {
      const ready = (member: CompiledGroupMember) => this.#dispatchable(admission, group.tenantId, member.binding.deployment);
      if (!capable.some(ready)) {
        const refusal = refusedSearch.find(({ member }) => ready(member));
        if (refusal !== undefined) throw refusal.error;
      }
    }
    return capable;
  }

  /**
   * Why one member refuses the request, or `undefined` when it admits it. A
   * member that refuses without a reason has none to give (`error` undefined).
   * `surfaces` marks the refusals a Group with no admitting member names in
   * place of its own: a missing capability, a file reference the member cannot
   * read, a search refusal and a request-phase fidelity refusal.
   */
  #memberRefusal(
    group: CompiledPublicGroup,
    member: CompiledGroupMember,
    request: CanonicalResponseRequest,
    required: ReturnType<typeof refusingRequestCapabilities>,
    references: ReturnType<typeof requestedFileReferences>,
    purpose: 'execute' | 'count',
  ): { readonly error: unknown; readonly surfaces: boolean } | undefined {
    const slice = singleWireOperation(group.group);
    const approved = approvedCompiledCapabilityIds(member.binding, slice.operationId);
    const missing = required.find(([capabilityId]) => !approved.includes(capabilityId));
    if (missing !== undefined) return { error: missing[1](group, slice, request), surfaces: true };
    // Admission bound the request's file references to one account, so
    // only that account's members carry them: this is what keeps every
    // retry, fallback and candidate on it.
    if (!this.#carriesFileReferences(group, member, references)) {
      return { error: fileReferenceRefusal('router.file_reference.incompatible_route', references, 'This member cannot read the provider file reference: another provider or account holds it, or its wire has no carrier for it.'), surfaces: true };
    }
    try {
      return this.#memberAdmits(group, member, this.#prepareMemberRequest(group, member, request, purpose)) ? undefined : { error: undefined, surfaces: false };
    } catch (error) {
      if (!admissionRefusal(error)) throw error;
      return { error, surfaces: searchRefusal(error) || (error instanceof FidelityError && error.phase === 'request') };
    }
  }

  /**
   * The refusal of the first member this call can dispatch to, in the
   * caller's provider order, for a Group whose admitting members it cannot
   * dispatch to. Those members' missing keys are not what keeps the request
   * from being served: the members that have keys refuse it, so the caller
   * hears why and can change the request. `undefined` when no member is
   * ready, so the Group stays unavailable.
   */
  #readyMemberRefusal(group: CompiledPublicGroup, request: CanonicalResponseRequest, context: CredentialContext, purpose: 'execute' | 'count' = 'execute'): unknown {
    const ready = orderByProviders(this.#eligibleMembers(group, context), context.providerOrder, memberProvider);
    if (ready.length === 0) return undefined;
    const required = refusingRequestCapabilities(request, singleWireOperation(group.group).providerDialectId);
    const references = requestedFileReferences(request);
    for (const member of ready) {
      const refused = this.#memberRefusal(group, member, request, required, references, purpose);
      if (refused?.error !== undefined) return refused.error;
    }
    return unsupportedRequestError(`Group ${group.group.groupId} has no ready member admitting the complete request`);
  }

  /**
   * Fetches a request's document URLs, before a member's native attempt is
   * charged, when its wire carries documents only inline.
   */
  #documentPreparation(group: CompiledPublicGroup, member: CompiledGroupMember): DocumentPreparation | undefined {
    const { documentFetch: fetchDocument, documentLimits: limits } = this.#ports;
    const operation = member.binding.deployment.operations.find((candidate) => candidate.operationId === singleWireOperation(group.group).operationId);
    if (operation === undefined) return undefined;
    const documents = fetchDocument !== undefined && documentUrlsFetchedFor(operation.providerDialectId);
    // A member reviewed to read image bytes only inline is sent each image URL
    // as the image it serves; with no fetch, or a URL it cannot be sent, the
    // request is refused before the provider is called.
    const images = approvedCompiledCapabilityIds(member.binding, singleWireOperation(group.group).operationId).includes(INLINE_IMAGE_ONLY_CAPABILITY);
    if (!documents && !images) return undefined;
    return async (request, signal) => {
      const aborted = signal === undefined ? {} : { signal };
      const prepared = documents ? await prepareDocumentParts(request, { fetchDocument: fetchDocument!, ...limits, ...aborted }) : request;
      return images ? prepareImageUrlParts(prepared, {
        fetchImage: fetchDocument,
        // A provider's own file URL is its owner's to read; file references are bound to that account.
        sentAsIs: (url) => providerFileUrlOwner(url) !== undefined,
        ...(limits?.maxDocuments === undefined ? {} : { maxImages: limits.maxDocuments }),
        ...(limits?.maxTotalDocumentBytes === undefined ? {} : { maxTotalImageBytes: limits.maxTotalDocumentBytes }),
        ...aborted,
      }) : prepared;
    };
  }

  /** The refusal for a request no member can admit, naming what the addressed model lacks. */
  #capabilityRefusal(group: CompiledPublicGroup, request: CanonicalResponseRequest, addressed?: string): GatewayError | undefined {
    return addressedRefusal(requestCapabilityRefusal(group, singleWireOperation(group.group), request), addressed);
  }

  /**
   * The members of the DeploymentGroup serving a request (a capability route
   * may change it) whose own bindings admit it, by the predicate routing uses,
   * before health checks. Passing a scope also checks credential readiness
   * and provider access. It dispatches nothing. A request
   * the Group itself refuses admits none.
   */
  admittingDeploymentIds(address: CompiledPublicAddress, request: CanonicalResponseRequest, scope?: CompiledDiscoveryContext): readonly string[] {
    const target = this.resolve(address, request, scope);
    if (!(target instanceof CompiledPublicGroup)) throw new CompiledGroupError('member admission reads a DeploymentGroup, not a ModelGroup');
    let prepared: CanonicalResponseRequest;
    try {
      prepared = this.#preparedRequest(target, request);
    } catch (error) {
      if (!admissionRefusal(error)) throw error;
      return Object.freeze([]);
    }
    return Object.freeze(this.#capableMembers(target, prepared)
      .filter((member) => scope === undefined || this.#discoverable(scope, target.tenantId, member.binding.deployment))
      .map((member) => member.deploymentId));
  }

  /** Inspect a fresh tool request without acquiring a credential or advancing
   * a routing cursor. A translation on any eligible fallback needs disclosure. */
  inspectToolRequest(address: CompiledPublicAddress, request: CanonicalResponseRequest, scope: CompiledDiscoveryContext): 'native' | 'translated' | undefined {
    const target = this.resolve(address, request, scope);
    const inspect = (group: CompiledPublicGroup, context: CredentialContext, ranking?: RequestRanking) => {
      try {
        const admission = ranking ? candidateAdmission(group, request) : { request, policy: request.fidelity };
        if (ranking && !admission.policy) return undefined;
        const prepared = this.#preparedRequest(group, admission.request);
        const effective = ranking ? withRankedEffort(prepared, ranking, group.group.canonicalModelId) : prepared;
        if (!this.#capableMembers(group, effective).some(({ binding }) =>
          this.#own(group).#discoverable(context, group.tenantId, binding.deployment))) return undefined;
        return PROJECTION_DEGRADATIONS.get(prepared)?.some((loss) =>
          loss.code === 'provider.degradation.responses.cached_search_as_live_search'
          || loss.code === 'provider.degradation.hosted_web_search_translated') ? 'translated' as const : 'native' as const;
      } catch (error) {
        if (!admissionRefusal(error)) throw error;
        return undefined;
      }
    };
    if (target instanceof CompiledPublicGroup) return inspect(target, scope);
    const configured = this.#admittedModelGroup(target, scope);
    const contextFor = (group: CompiledPublicGroup) => modelGroupProviderContext(configured.modelGroup, group, scope);
    const approved = scopedRanking(configured, (group) => this.#eligibleMembers(group, contextFor(group)));
    try {
      const ranking = requestRanking(target, approved, request, undefined, this.#budgetDroppingCandidates(approved, request),
        this.#effortDroppingCandidates(approved, request));
      let result: 'native' | undefined;
      for (const group of this.#rankedModelGroupCandidates({ ...approved, selection: ranking.selection })) {
        const mode = inspect(group, contextFor(group), ranking);
        if (mode === 'translated') return mode;
        if (mode) result = mode;
      }
      return result;
    } catch (error) {
      if (!admissionRefusal(error)) throw error;
      return undefined;
    }
  }

  #pinnedProviders: ReadonlySet<string> | undefined;

  /** Every provider a deployment of this configuration, or of a router's foreign member, is on. */
  #knownProviders(): ReadonlySet<string> {
    this.#pinnedProviders ??= new Set([...this.#byId.values(), ...this.#owners.keys()]
      .flatMap((group) => APPROVED_GROUPS.get(group)?.members.map((member) => member.binding.deployment.providerId) ?? []));
    return this.#pinnedProviders;
  }

  /**
   * Every member a target can reach, each with its Group and the provider
   * context its walk uses: a Group's own and its fallback Groups', or each
   * router candidate's under the router's own provider limits. Structural
   * only: readiness and the request's admission are not consulted.
   */
  #pinMembers(target: CompiledPublicTarget, context: CredentialContext): readonly PinMember[] {
    const membersOf = (root: CompiledPublicGroup, memberContext: CredentialContext, candidate: boolean) => this.#reachableGroups(root).flatMap((group) => (
      APPROVED_GROUPS.get(group)?.members.map((member) => ({ tenantId: group.tenantId, group, deployment: member.binding.deployment, context: memberContext, candidate, root: group === root })) ?? []
    ));
    if (!(target instanceof CompiledPublicModelGroup)) return membersOf(target, context, false);
    const approved = APPROVED_MODEL_GROUPS.get(target);
    if (approved === undefined) return [];
    return approved.dialect.candidates.flatMap((candidate) => {
      const group = this.#candidateGroup(candidate.groupId);
      return group === undefined ? [] : membersOf(group, modelGroupProviderContext(approved.modelGroup, group, context), true);
    });
  }

  /**
   * The request one reachable Group would admit, prepared as routing prepares
   * it: a router candidate's under its own fidelity policy. `undefined` when
   * the Group refuses it outright, with that refusal, or cannot prepare it
   * for another reason, which is the walk's to report, not the pin's.
   */
  #pinGroupRequest(member: PinMember, request: CanonicalResponseRequest): PinGroupRequest {
    const owner = this.#own(member.group);
    try {
      const { policy, request: admitted } = member.candidate ? candidateAdmission(member.group, request) : { policy: request.fidelity, request };
      if (member.candidate && policy === undefined) {
        return { refusal: unsupportedRequestError(`Group ${member.group.group.groupId} rejects fidelity policy ${request.fidelity ?? 'strict'}`) };
      }
      return { prepared: owner.#preparedRequest(member.group, admitted) };
    } catch (error) {
      return admissionRefusal(error) ? { refusal: error } : {};
    }
  }

  /**
   * Of the members this call could dispatch to without its pin, those that
   * admit the request, and, when none does, the first one's refusal: what the
   * caller must change for any provider configured here to serve it. Only a
   * root Group's members count: the walk reaches a same-model fallback only
   * through a root member it could dispatch to, which a pin to the fallback's
   * provider alone leaves none of. Members are judged for `purpose`, as the
   * walk judges them: a count admits what only execution needs.
   */
  #pinAlternatives(members: readonly PinMember[], request: CanonicalResponseRequest, purpose: 'execute' | 'count'): { readonly serving: readonly PinMember[]; readonly refusal?: unknown } {
    const ready = members.filter((member) => member.root);
    const prepared = new Map<string, PinGroupRequest>();
    const admitting = new Map<string, ReadonlySet<string>>();
    const groupRequest = (member: PinMember) => {
      const key = `${member.candidate}:${member.group.group.groupId}`;
      let entry = prepared.get(key);
      if (entry === undefined) prepared.set(key, entry = this.#pinGroupRequest(member, request));
      return { key, entry };
    };
    const serving = ready.filter((member) => {
      const { key, entry } = groupRequest(member);
      if (entry.prepared === undefined) return false;
      let ids = admitting.get(key);
      if (ids === undefined) admitting.set(key, ids = new Set(this.#own(member.group).#capableMembers(member.group, entry.prepared, undefined, undefined, purpose).map((capable) => capable.deploymentId)));
      return ids.has(member.deployment.deploymentId);
    });
    if (serving.length > 0) return { serving };
    for (const member of ready) {
      const { entry } = groupRequest(member);
      const refusal = entry.prepared === undefined ? entry.refusal : this.#own(member.group).#readyMemberRefusal(member.group, entry.prepared, member.context, purpose);
      if (refusal !== undefined) return { serving, refusal };
    }
    return { serving };
  }

  /**
   * Refuse, before routing, a request whose own provider pin leaves nothing
   * that can serve it, naming the providers that could for this caller. An
   * unknown provider id is a malformed pin. A pin to providers that serve the
   * target but every one of which the caller's authority blocks is left to
   * the walk, which refuses it as that authority's limit; a follow-up whose
   * stored state belongs to a provider the pin leaves out names that provider.
   */
  #assertPinServable(target: CompiledPublicTarget, context: CredentialContext & { readonly requiredServingReceipt?: CompiledServingReceipt }, request?: CanonicalResponseRequest, purpose: 'execute' | 'count' = 'execute'): void {
    // A caller's order is only a preference, so the one thing it can be refused
    // for is naming an id that is no provider here; it is checked before the pin.
    if (context.providerOrder !== undefined) refuseUnknownProviders(context.providerOrder, this.#knownProviders(), PROVIDER_ORDER_HEADER);
    const pin = requestProviderPin(context.providerConfinement);
    if (pin === undefined) return;
    refuseUnknownProviders(pin, this.#knownProviders(), PROVIDER_PIN_HEADER);
    const members = this.#pinMembers(target, withoutRequestPin(context));
    const receipt = context.requiredServingReceipt;
    if (receipt !== undefined && receipt.kind !== 'provider-managed') {
      const served = members.find((member) => member.deployment.deploymentId === receipt.serving.deploymentId);
      if (served !== undefined && !pin.includes(served.deployment.providerId)) {
        throw new CompiledProviderNotServedError(pin, [served.deployment.providerId], 'continuation');
      }
    }
    const ready = members.filter((member) => this.#dispatchable(member.context, member.tenantId, member.deployment));
    if (ready.some((member) => pin.includes(member.deployment.providerId))) return;
    const pinned = members.filter((member) => pin.includes(member.deployment.providerId));
    const blocked = pinned.length > 0 && pinned.every((member) => (
      excludesProvider(member.context, member.deployment) || !providerAllowed(member.context.providerConfinement, member.deployment.providerId)
    ));
    if (blocked) return;
    // Recommend only a provider that would serve the request as sent; with
    // none, say what the providers that have keys here refuse instead.
    const { serving, refusal } = request === undefined ? { serving: ready } : this.#pinAlternatives(ready, request, purpose);
    throw new CompiledProviderNotServedError(pin, serving.map((member) => member.deployment.providerId), pinned.length === 0 ? 'not-serving' : 'not-ready', refusal);
  }

  /**
   * Whether this call may dispatch to `deployment`: the caller's authority does
   * not exclude its provider, and its endpoint configuration and credentials
   * are ready. Every request-path readiness decision goes through here, and
   * exclusion is checked first, so an excluded provider is never probed.
   * Without a context it is the inventory's credential-only predicate.
   */
  #dispatchable(context: CredentialContext | undefined, tenantId: string, deployment: CompiledDeployment): boolean {
    const owner = this.#foreignOwner(tenantId);
    if (owner !== undefined) return owner.#dispatchable(context, tenantId, deployment);
    if (excludesProvider(context, deployment) || !providerAllowed(context?.providerConfinement, deployment.providerId)) return false;
    const listing = this.#requestCandidates(context, tenantId, deployment);
    if (listing !== undefined) {
      // The host's own readiness answer has no request; this call's keys decide.
      try { resolveCompiledEndpoint({ tenantId, deployment }, this.#ports.slotResolver); } catch { return false; }
      return listing.candidates.some((candidate) => candidate.enabled);
    }
    // Credential availability is a gateway boundary. Fail closed if an
    // untyped/malformed gateway implementation returns a truthy non-boolean
    // (including a Promise) rather than the synchronous boolean contract.
    return this.#ports.authentication.isReady({ tenantId, deployment }) === true;
  }

  /**
   * The keys this call may use for a deployment, listed by the host once per
   * call. Undefined where the host lists none: it has one credential per
   * deployment, inventory has no call to list for, and a provider the call
   * excludes is never asked.
   */
  #requestCandidates(context: CredentialContext | undefined, tenantId: string, deployment: CompiledDeployment): CompiledCredentialCandidates | undefined {
    const list = this.#ports.authentication.candidates;
    if (list === undefined || context === undefined || excludesProvider(context, deployment) || !providerAllowed(context.providerConfinement, deployment.providerId)) return undefined;
    const listings = context[REQUEST_CREDENTIALS]?.listings;
    const key = JSON.stringify([tenantId, deployment.deploymentId]);
    const known = listings?.get(key);
    if (known !== undefined) return known;
    const listing = snapshotCredentialCandidates(list({ tenantId, deployment }, context.credentialScope));
    listings?.set(key, listing);
    return listing;
  }

  #credentialAffinity(tenantId: string, deployment: CompiledDeployment): boolean | 'require-lease' {
    const owner = this.#foreignOwner(tenantId);
    if (owner !== undefined) return owner.#credentialAffinity(tenantId, deployment);
    const policy = this.#ports.authentication.credentialAffinity?.({ tenantId, deployment });
    return policy === 'require-lease' ? policy : policy === true;
  }

  #tracksCredentialAffinity(tenantId: string, deployment: CompiledDeployment): boolean {
    return this.#credentialAffinity(tenantId, deployment) !== false;
  }

  /** The enabled keys a call has for a deployment, in pool order. Undefined where the host lists no keys. */
  #keyOrder(context: CredentialContext, tenantId: string, deployment: CompiledDeployment): readonly EnabledCredentialCandidate[] | undefined {
    const listing = this.#requestCandidates(context, tenantId, deployment);
    if (listing === undefined) return undefined;
    const pin = context[REQUEST_CREDENTIALS]?.continuation;
    const enabled = listing.candidates.filter((candidate): candidate is EnabledCredentialCandidate => (
      candidate.enabled && (pin?.candidateId === undefined || pin.candidateId === candidate.candidateId)
    ));
    if (enabled.length === 0) throw new CompiledGroupError(`Deployment ${deployment.deploymentId} has no enabled credential candidate`);
    return enabled;
  }

  /**
   * `keys` in the order an unpinned call tries them. `fill-first` is pool
   * order. `rotate` starts one `usable` key later for each call, and the keys
   * that are not usable follow in pool order: among the workspace's own keys
   * while one is enabled, followed by the keys appended from the global pool,
   * which take turns among themselves only for a call with no usable key of
   * its own. Every enabled key is usable where the host tracks no key health.
   */
  #turnOrder(
    context: CredentialContext, tenantId: string, deployment: CompiledDeployment, keys: readonly EnabledCredentialCandidate[],
    usable: (key: EnabledCredentialCandidate) => boolean = () => true,
  ): readonly EnabledCredentialCandidate[] {
    const listing = this.#requestCandidates(context, tenantId, deployment);
    if (listing?.strategy !== 'rotate') return keys;
    const { kind, reference } = deployment.credentialResolverRef;
    const own = listing.candidates[0]?.origin === 'workspace' ? listing.candidates.filter((candidate) => candidate.origin === 'workspace') : listing.candidates;
    const turn = (pool: readonly CompiledCredentialCandidate[], take: boolean): readonly EnabledCredentialCandidate[] => {
      const enabled = keys.filter((key) => pool.includes(key));
      if (enabled.length < 2) return enabled;
      // One position per slot and candidate list, shared by every deployment that signs from it.
      const id = JSON.stringify([tenantId, kind, reference, pool.map((candidate) => candidate.candidateId)]);
      const turns = context[REQUEST_CREDENTIALS]?.turns;
      const taken = turns?.get(id);
      if (taken !== undefined) return [...taken.flatMap((candidateId) => enabled.filter((key) => key.candidateId === candidateId)), ...enabled.filter((key) => !taken.includes(key.candidateId))];
      const spread = enabled.filter(usable);
      if (spread.length === 0) return enabled;
      const start = this.#rotateStart(context, id, take) % spread.length;
      const order = [...spread.slice(start), ...spread.slice(0, start), ...enabled.filter((key) => !spread.includes(key))];
      if (take) turns?.set(id, order.map((key) => key.candidateId));
      return order;
    };
    const first = turn(own, true);
    const appended = listing.candidates.slice(own.length);
    return [...first, ...turn(appended, !first.some(usable))];
  }

  /**
   * The position a call starts from in one pool. Taking the turn moves the
   * pool on for the next call; a call takes one turn in a pool however many
   * deployments and Groups it walks. A key move inside a call takes none.
   */
  #rotateStart(context: CredentialContext, pool: string, take: boolean): number {
    const starts = context[REQUEST_CREDENTIALS]?.starts;
    const start = starts?.get(pool) ?? this.#rotateCursors.get(pool) ?? 0;
    if (!take || starts?.has(pool) === true) return start;
    starts?.set(pool, start);
    this.#rotateCursors.delete(pool);
    this.#rotateCursors.set(pool, start + 1);
    if (this.#rotateCursors.size > ROTATE_CURSOR_LIMIT) this.#rotateCursors.delete(this.#rotateCursors.keys().next().value!);
    return start;
  }

  /** A deployment whose credential slot holds several keys, so state its provider holds belongs to one of them. */
  #pooled(context: CredentialContext | undefined, tenantId: string, deployment: CompiledDeployment): boolean {
    const owner = this.#foreignOwner(tenantId);
    if (owner !== undefined) return owner.#pooled(context, tenantId, deployment);
    return this.#requestCandidates(context, tenantId, deployment)?.pooled === true;
  }

  /**
   * The keys of a pooled deployment this call has signed with, in any Group
   * it has walked. Undefined where the slot is not pooled: a deployment with
   * one key is tried again wherever the walk meets it.
   */
  #triedKeys(context: CredentialContext, tenantId: string, deployment: CompiledDeployment): Set<string> | undefined {
    const tried = context[REQUEST_CREDENTIALS]?.tried;
    if (tried === undefined || !this.#pooled(context, tenantId, deployment)) return undefined;
    const key = JSON.stringify([tenantId, deployment.deploymentId]);
    const known = tried.get(key) ?? new Set<string>();
    tried.set(key, known);
    return known;
  }

  /** Whether the call may still try a deployment it can dispatch to. A pooled one runs out when the call has signed with each of its enabled keys. */
  #keyLeft(context: CredentialContext, tenantId: string, deployment: CompiledDeployment): boolean {
    const tried = this.#triedKeys(context, tenantId, deployment);
    return tried === undefined || this.#requestCandidates(context, tenantId, deployment)!.candidates.some((candidate) => candidate.enabled && !tried.has(candidate.candidateId));
  }

  /** The enabled keys of a pooled deployment the call has not signed with, in pool order, each with its health ids. Undefined where the slot is not pooled. */
  #untriedKeys(context: CredentialContext, tenantId: string, deployment: CompiledDeployment) {
    const tried = this.#triedKeys(context, tenantId, deployment);
    return tried === undefined ? undefined : this.#keyOrder(context, tenantId, deployment)!
      .filter((key) => !tried.has(key.candidateId)).map((key) => ({ key, ids: keyHealthIds(tenantId, deployment, key) }));
  }

  /**
   * The members an unpinned request may still try once provider key cooling
   * is read. A pooled member whose every key left is cooling, or is another
   * attempt's recovery trial, is not tried. With no member left the request
   * is refused here, without an attempt.
   */
  #keyCoolingMembers(group: CompiledPublicGroup, members: readonly CompiledGroupMember[], context: CredentialContext, health: HealthTracker): readonly CompiledGroupMember[] {
    const snapshot = health.snapshot();
    // When the first route stops cooling: each route waits for the later of its two scopes. Undefined once anything but a running key cooldown holds a route back.
    let soonest: number | undefined = Number.POSITIVE_INFINITY;
    const left = members.filter((member) => {
      const keyed = this.#keyHealth(context, group.tenantId, member.binding.deployment, snapshot);
      if (keyed === undefined || !keyed.none) return true;
      soonest = soonest === undefined || keyed.until === undefined ? undefined : Math.min(soonest, keyed.until);
      return false;
    });
    if (left.length === 0) throw keyCoolingRefusal(group.group.publicModelId, `Group ${group.group.groupId}`, soonest === undefined ? undefined : soonest - (this.#ports.now ?? Date.now)());
    return left;
  }

  /**
   * What the keys an unpinned request has left for a pooled deployment say of
   * it, read without claiming anything. `none`: every one is cooling or is
   * another attempt's recovery trial. `until`: when the first stops cooling,
   * each waiting for the later of its two scopes, where a running key
   * cooldown holds every one back. Undefined where the slot is not pooled, or
   * the call has tried every key.
   */
  #keyHealth(context: CredentialContext, tenantId: string, deployment: CompiledDeployment, snapshot: HealthSnapshot): { readonly none: boolean; readonly until: number | undefined } | undefined {
    const routes = this.#untriedKeys(context, tenantId, deployment)?.map(({ ids }) => keyRouteHealth(snapshot, ids));
    if (routes === undefined || routes.length === 0) return undefined;
    return {
      none: routes.every((route) => route.until !== undefined || route.held),
      until: routes.some((route) => route.until === undefined || route.held) ? undefined : Math.min(...routes.map((route) => route.until!)),
    };
  }

  /**
   * One identity per key that could own provider state sent to a deployment,
   * disabled keys included, so two deployments that list different keys are
   * two owners. Where no key is listed the deployment is its own identity.
   */
  #keyedIdentities(
    context: CredentialContext, tenantId: string, deployment: CompiledDeployment,
    identity: (deployment: CompiledDeployment, candidateId?: string) => string,
  ): readonly string[] {
    const owner = this.#foreignOwner(tenantId);
    // A call that excludes a foreign member's provider reaches none of its keys.
    if (owner !== undefined) return excludesProvider(context, deployment) ? [] : owner.#keyedIdentities(context, tenantId, deployment, identity);
    if (!providerAllowed(context.providerConfinement, deployment.providerId)) return [];
    const candidates = this.#requestCandidates(context, tenantId, deployment)?.candidates ?? [];
    return candidates.length === 0 ? [identity(deployment)] : candidates.map((candidate) => identity(deployment, candidate.candidateId));
  }

  /** Members this call may dispatch to; ModelGroup inventory supplies authored limits only. */
  #eligibleMembers(group: CompiledPublicGroup, context?: CredentialContext): readonly CompiledGroupMember[] {
    return this.#approval(group).members.filter((member) => this.#dispatchable(context, group.tenantId, member.binding.deployment));
  }

  /**
   * What a pin refusal over one Group's admitting members may recommend: the
   * members this call could dispatch to without its pin. `refusal` answers
   * when none qualifies.
   */
  #pinAlternativesIn(tenantId: string, context: CredentialContext, refusal: () => unknown): PinAlternatives {
    const authority = withoutRequestPin(context);
    return { servable: (deployment) => this.#dispatchable(authority, tenantId, deployment), refusal };
  }

  /**
   * The refusal for a stated effort that no member this request can reach
   * admits, when one of them admits the rest of the request. It names the
   * efforts those members admit. A member that binds no effort never takes an
   * effort request: nothing is dropped and nothing is dispatched.
   */
  #reachableEffortRefusal(group: CompiledPublicGroup, request: CanonicalResponseRequest, context: CredentialContext): CompiledGroupError | undefined {
    const effort = request.reasoning?.effort;
    if (effort == null) return undefined;
    const reachable = this.#eligibleMembers(group, context);
    if (reachable.length === 0) return undefined;
    const { effort: _effort, ...reasoning } = request.reasoning!;
    const withoutEffort: CanonicalResponseRequest = { ...request, reasoning };
    const ids = new Set(reachable.map((member) => member.deploymentId));
    if (!this.#capableMembers(group, withoutEffort).some((member) => ids.has(member.deploymentId))) return undefined;
    const offered = groupClientProfile(group, reachable).reasoningEfforts;
    return new CompiledGroupError(`Group ${group.group.groupId} has no reachable member admitting reasoning effort ${String(effort)}`, {
      kind: 'UnsupportedRequest', publicReason: 'reasoning-effort-value-unadmitted',
      ...(offered.length === 0 ? {} : { publicValues: offered }), publicFieldOmitted: false,
    });
  }

  #discoverable(context: CredentialContext | undefined, tenantId: string, deployment: CompiledDeployment): boolean {
    try {
      return this.#dispatchable(context, tenantId, deployment);
    } catch (error) {
      // A host can refuse a pooled deployment for an undeclared workspace. Other deployments may still be usable.
      if (context !== undefined && error instanceof GatewayError && error.kind === 'Forbidden') return false;
      throw error;
    }
  }

  /**
   * Deployment ids, sorted and distinct, of every admitted Group's members
   * whose endpoint configuration and credentials are ready now, by the
   * predicate routing uses with no caller exclusion. With a credential scope
   * (a workspace), only the keys that scope may use count. Dispatches nothing.
   */
  readyDeploymentIds(credentialScope?: string): readonly string[] {
    const ready = new Set<string>();
    const context: CredentialContext | undefined = credentialScope === undefined ? undefined : { credentialScope };
    for (const group of this.#byId.values()) {
      for (const member of this.#approval(group).members) {
        if (this.#discoverable(context, group.tenantId, member.binding.deployment)) ready.add(member.deploymentId);
      }
    }
    return Object.freeze([...ready].sort());
  }

  /** Inspect bindings only: never prepares a request, lists scoped keys, or dispatches. */
  inspectModelGroup(input: ModelGroupReadinessInput): ModelGroupReadiness {
    return this.#inspectModelGroup(input);
  }

  #inspectModelGroup(input: ModelGroupReadinessInput, context?: CredentialContext): ModelGroupReadiness {
    const candidates = input.members.map((member) => {
      const group = this.#candidateGroup(member.groupId);
      let reason: string | undefined;
      if (group === undefined || group.group.canonicalModelId !== member.modelId) reason = 'missing-group';
      else if (!group.group.enabled) reason = 'disabled';
      else {
        const layers = member.providers === undefined ? [] : [{ source: 'router preview provider limit', providers: member.providers }];
        const permitted = this.#approval(group).members.filter(({ binding: { deployment } }) => providerAllowed(layers, deployment.providerId));
        if (permitted.length === 0) reason = 'provider-filter';
        else if (!permitted.some(({ binding: { deployment } }) => this.#discoverable(context, group.tenantId, deployment))) reason = 'not-ready';
      }
      return Object.freeze({ modelId: member.modelId, groupId: member.groupId, available: reason === undefined, ...(reason === undefined ? {} : { reason }) });
    });
    const ready = new Set(candidates.filter((candidate) => candidate.available).map((candidate) => candidate.modelId));
    const pick = input.rankedModels.find((modelId) => ready.has(modelId));
    return Object.freeze({ candidates: Object.freeze(candidates), ...(pick === undefined ? {} : { pick }) });
  }

  async submitBatch(
    address: CompiledPublicAddress,
    submission: CompiledBatchSubmission,
    context?: CompiledBatchContext,
  ): Promise<CompiledBatchJob> {
    const { tenantId, clientDialectId, publicModelId } = address;
    const publicAddress = Object.freeze({ tenantId, clientDialectId, publicModelId });
    const format = submission.operation;
    const items = snapshotBatchItems(format, submission.items);
    if (items.some(requestsBatchSearch)) throw unsupportedRequestError('Native Batch cannot preserve hosted web search', 'web-search-unsupported');
    const pinnedTarget = requestProviderPin(context?.providerConfinement) === undefined && context?.providerOrder === undefined ? undefined : this.#byAddress.get(addressKey(publicAddress));
    if (pinnedTarget !== undefined) this.#assertPinServable(pinnedTarget, snapshotCallCredentials(context));
    const first = this.#batchCandidates(publicAddress, format, context).next();
    if (first.done === true) {
      if (first.value.excluded) throw new CompiledProviderExcludedError();
      throw unsupportedRequestError('no available deployment supports Native Batch for this request format');
    }
    const { driver, identity, operation, origin, headers, pooled, authorizer } = first.value;
    // A job belongs to the key that submitted it, and a locator names no key yet.
    if (pooled) throw unsupportedRequestError('Native Batch cannot choose among the provider keys of a pooled deployment');
    const { deploymentId, upstreamModelId } = identity.deployment;
    const binding = await nativeBatchBinding(identity.deployment, operation, origin, headers, this.#ports.nativeBatch);
    const requests = format === 'generateContent' ? items : items.map(({ customId, body }) => ({ customId, body: { ...body, model: upstreamModelId } }));
    const resolved = authorizer();
    const authorize = context?.providerFileAccount === undefined ? resolved : requireProviderFileAccount(resolved, context.providerFileAccount);
    const http = nativeBatchConnection(format, origin, headers, authorize, this.#ports.fetchImpl ?? fetch);
    observeBatchDispatch(context, { publicModelId, deploymentId, providerId: identity.deployment.providerId, operation: format });
    // Submission can create a paid job even if its response is lost.
    const job = await driver.submit(http, requests, context?.signal);
    const locator = Object.freeze({ address: publicAddress, operation: format, deploymentId, upstreamId: job.id, binding });
    return Object.freeze({ ...job, deploymentId, locator });
  }

  async reopenBatch(locator: CompiledBatchLocator, context?: CompiledBatchContext): Promise<NativeBatchLifecycle> {
    const { address, operation: format, deploymentId, upstreamId, binding } = locator;
    // A job already submitted stays readable and cancellable, whatever the
    // caller's exclusion now: it gates new dispatch, not paid work in flight.
    const { excludedProviders: _excluded, ...reopening } = context ?? {};
    const first = this.#batchCandidates(address, format, reopening, deploymentId).next();
    // Nothing says which key of a pooled deployment submitted the job.
    if (first.done !== true && !first.value.pooled) {
      const { driver, identity, operation, origin, headers, authorizer } = first.value;
      if (binding === await nativeBatchBinding(identity.deployment, operation, origin, headers, this.#ports.nativeBatch)) {
        const authorize = authorizer();
        observeBatchDispatch(context, { publicModelId: address.publicModelId, deploymentId, providerId: identity.deployment.providerId, operation: format });
        return driver.open(nativeBatchConnection(format, origin, headers, authorize, this.#ports.fetchImpl ?? fetch), upstreamId);
      }
    }
    throw new CompiledGroupError('Native Batch job is unavailable', { kind: 'NotFound' });
  }

  /**
   * The one account a caller keeps Gemini Files in: the account behind every
   * ready Gemini deployment the caller may reach whose API origin is a
   * reviewed file origin of its provider. A request naming one of those
   * files binds to the same account (`#bindFileReferences`), so a file kept
   * here is read there. None is refused, and so is more than one (two
   * credentials, or a pool of keys), since a file lives in exactly one.
   */
  async providerFileAccount(context?: CompiledBatchContext): Promise<CompiledProviderFileAccount> {
    const scope = context?.exposureScope;
    const exclusion = snapshotCallCredentials(context);
    const inScope = (publicModelId: string) => scope?.kind !== 'models' || scope.publicModelIds.includes(publicModelId);
    const groups = new Set<CompiledPublicGroup>();
    for (const target of this.#byAddress.values()) {
      if (target instanceof CompiledPublicGroup) {
        if (target.group.enabled && inScope(target.group.publicModelId)) groups.add(target);
      } else if (target.enabled && inScope(target.publicModelId)) {
        for (const candidate of compiledModelGroupCandidates(target)) if (candidate.group.enabled && !this.#owners.has(candidate)) groups.add(candidate);
      }
    }
    const accounts = new Map<string, { readonly identity: CompiledBindingIdentity; readonly operation: CompiledOperationContract }>();
    for (const group of groups) {
      for (const { binding: { deployment } } of this.#approval(group).members) {
        const operation = deployment.operations.find((candidate) => candidate.operationId === singleWireOperation(group.group).operationId);
        if (operation?.providerDialectId !== GEMINI_FILE_STORE_DIALECT) continue;
        if (providerFileUrlOwner(`${deployment.providerApiOrigin}/`) !== deployment.providerId) continue;
        if (!this.#dispatchable(exclusion, group.tenantId, deployment)) continue;
        for (const account of this.#keyedIdentities(exclusion, group.tenantId, deployment, fileReferenceAccount)) {
          if (!accounts.has(account)) accounts.set(account, { identity: { tenantId: group.tenantId, deployment }, operation });
        }
      }
    }
    if (accounts.size === 0) throw new CompiledGroupError('no Gemini model this key may use keeps files on this gateway', { kind: 'NotFound' });
    if (accounts.size > 1) throw unsupportedRequestError('Files need exactly one Google key, and this key reaches more than one');
    const { identity, operation } = accounts.values().next().value!;
    const endpoint = resolveCompiledEndpoint(identity, this.#ports.slotResolver);
    const origin = new URL(endpoint.origin);
    // The store's paths sit at the origin's root; a path-scoped override has none.
    if (origin.pathname !== '/') throw unsupportedRequestError('Files are unavailable through a path-scoped Gemini endpoint');
    const keys = this.#keyOrder(exclusion, identity.tenantId, identity.deployment);
    const authorize = keys === undefined ? this.#ports.authentication.resolve(identity, operation) : keys[0]!.authorizer(operation);
    const url = `${origin.origin}/v1beta/files`;
    const authorization = requestAuthorization(authorize, origin.origin);
    const headers = await authorization.headers({ method: 'GET', url, headers: endpoint.headers, body: '' }, context?.signal ?? new AbortController().signal);
    const account = await providerFileIdentity(url, headers);
    if (account === undefined) throw unsupportedRequestError('Files need a Google API key');
    return Object.freeze({
      providerId: identity.deployment.providerId,
      account,
      origin: origin.origin,
      send: providerFileSender(origin.origin, endpoint.headers, requireProviderFileAccount(authorize, account), this.#ports.fetchImpl ?? fetch),
    });
  }

  /** Dispatchable Batch deployments in order; once exhausted, whether exclusion removed one that has a driver. */
  *#batchCandidates(
    address: CompiledPublicAddress,
    format: NativeBatchOperation,
    context?: CompiledBatchContext,
    pinnedDeploymentId?: string,
  ) {
    const scope = context?.exposureScope;
    if (scope?.kind === 'models' && !scope.publicModelIds.includes(address.publicModelId)) {
      throw new CompiledGroupError('public address is outside the authenticated exposure scope', { kind: 'NotFound' });
    }
    const exclusion = snapshotCallCredentials(context);
    const target = this.resolve(address);
    const modelGroup = target instanceof CompiledPublicGroup ? undefined : this.#admittedModelGroup(target, exclusion);
    // Native Batch runs on this configuration's own deployments only.
    const groups = target instanceof CompiledPublicGroup ? [target] : this.#rankedModelGroupCandidates(modelGroup!).filter((group) => !this.#owners.has(group));
    let excluded = false;
    const confined: CompiledDeployment[] = [];
    // The ones this call could dispatch to without its own pin: all a pin refusal may recommend.
    const servable = new Set<string>();
    let candidateRefusal: CompiledProviderConfinementError | undefined;
    for (const group of groups) {
      const candidateContext = modelGroup === undefined ? exclusion : modelGroupProviderContext(modelGroup.modelGroup, group, exclusion);
      // Batch queues are separate from the engine's real-time key cooling.
      // The job goes to the first provider of the caller's order that can run it.
      for (const { binding: { deployment } } of orderByProviders(this.#approval(group).members, exclusion.providerOrder, memberProvider)) {
        if (pinnedDeploymentId !== undefined && deployment.deploymentId !== pinnedDeploymentId) continue;
        const operation = deployment.operations.find((operation) => operation.operationId === singleWireOperation(group.group).operationId);
        if (operation === undefined) continue;
        const driver = nativeBatchDriver(deployment, operation, format, this.#ports.nativeBatch);
        if (driver === undefined) continue;
        confined.push(deployment);
        if (this.#dispatchable(withoutRequestPin(candidateContext), group.tenantId, deployment)) servable.add(deployment.deploymentId);
        if (!providerAllowed(candidateContext.providerConfinement, deployment.providerId)) {
          try { assertProviderConfinement(candidateContext, [deployment]); } catch (error) {
            if (!(error instanceof CompiledProviderConfinementError)) throw error;
            candidateRefusal ??= error;
          }
          continue;
        }
        excluded ||= excludesProvider(exclusion, deployment);
        const identity = { tenantId: group.tenantId, deployment };
        if (!this.#dispatchable(candidateContext, group.tenantId, deployment)) continue;
        const endpoint = resolveCompiledEndpoint(identity, this.#ports.slotResolver);
        const origin = nativeBatchOrigin(deployment, endpoint, this.#ports.nativeBatch);
        if (origin === undefined) continue;
        yield {
          driver, identity, operation, origin, headers: endpoint.headers, pooled: this.#pooled(exclusion, group.tenantId, deployment),
          // Only a host that lists no keys signs with its one credential.
          authorizer: () => {
            const keys = this.#keyOrder(exclusion, group.tenantId, deployment);
            return keys === undefined ? this.#ports.authentication.resolve(identity, operation) : keys[0]!.authorizer(operation);
          },
        };
      }
    }
    assertProviderConfinement(exclusion, confined, undefined, { servable: (deployment) => servable.has(deployment.deploymentId) });
    if (candidateRefusal !== undefined) throw candidateRefusal;
    return { excluded };
  }

  listed(): readonly CompiledPublicGroup[] {
    return [...this.#byId.values()].filter((group) => group.group.enabled && group.group.discovery.listed && this.#eligibleMembers(this.#availableTransport(group)).length > 0);
  }

  routes(): CompiledRoutes {
    return Object.freeze({
      groups: Object.freeze([...this.#byId.values()].map((group) => groupRoute(group, singleWireOperation(group.group)))),
      modelGroups: Object.freeze(this.#modelGroups.map((handle) => modelGroupRoute(handle, APPROVED_MODEL_GROUPS.get(handle)!))),
    });
  }

  all(scope?: CompiledDiscoveryContext): readonly CompiledGroupInventory[] {
    const context = scope === undefined ? undefined : snapshotCallCredentials(scope);
    const memo: DiscoverableMemo = new Map();
    return Object.freeze([...this.#byId.values()].map((group) => {
      const alternateId = group.group.routing.whenUnavailableGroupId;
      const alternate = alternateId === undefined ? undefined : this.#byId.get(alternateId);
      const primary = this.#discoveryMembers(group, context, [], memo);
      const serving = primary.length === 0 && alternate?.group.enabled ? alternate : group;
      const ready = serving === group ? primary : this.#discoveryMembers(serving, context, [], memo);
      const reachable = alternate?.group.enabled ? [...this.#reachableGroups(group), ...this.#reachableGroups(alternate)] : this.#reachableGroups(group);
      return Object.freeze({
        ...groupRoute(group, singleWireOperation(group.group), ready, serving),
        available: ready.length > 0,
        readyProviderIds: this.#readyProviders(reachable, context, [], memo),
        nativeBatch: this.#batchCapabilities([group], group.group.enabled),
      });
    }));
  }

  /**
   * `#discoverable`, asked once per deployment for one inspection: every Group
   * and fallback that names a deployment, and both `available` and the ready
   * providers, share the answer, since a call's credentials can't change
   * during one listing.
   */
  #discoverableOnce(memo: DiscoverableMemo, context: CredentialContext | undefined, tenantId: string, deployment: CompiledDeployment): boolean {
    const key = `${tenantId}\0${deployment.deploymentId}`;
    const known = memo.get(key);
    if (known !== undefined) return known;
    const answer = this.#discoverable(context, tenantId, deployment);
    memo.set(key, answer);
    return answer;
  }

  #discoveryMembers(group: CompiledPublicGroup, context: CredentialContext | undefined, layers: ReturnType<typeof modelGroupProviderLayers>, memo: DiscoverableMemo): readonly CompiledGroupMember[] {
    return this.#approval(group).members.filter(({ binding: { deployment } }) => (
      providerAllowed(layers, deployment.providerId) && this.#discoverableOnce(memo, context, group.tenantId, deployment)
    ));
  }

  /**
   * The providers of the Groups' members a call with `context` could dispatch
   * to now, sorted; a router's provider `layers` narrow them without making
   * the inspection a request that lists credentials.
   */
  #readyProviders(groups: readonly CompiledPublicGroup[], context: CredentialContext | undefined, layers: ReturnType<typeof modelGroupProviderLayers> = [], memo: DiscoverableMemo = new Map()): readonly string[] {
    return Object.freeze([...new Set(groups.flatMap((group) => APPROVED_GROUPS.get(group)?.members
      .filter(({ binding: { deployment } }) => providerAllowed(layers, deployment.providerId) && this.#discoverableOnce(memo, context, group.tenantId, deployment))
      .map(({ binding: { deployment } }) => deployment.providerId) ?? []))].sort());
  }

  /**
   * Every enabled deployment an admitted Group or its fallbacks reaches, with
   * the facts a model's providers are listed by and whether a call with
   * `scope` could dispatch to it now. Inspection only.
   */
  deploymentProfiles(scope?: CompiledDiscoveryContext): readonly CompiledDeploymentProfile[] {
    const context = scope === undefined ? undefined : snapshotCallCredentials(scope);
    const profiles = new Map<string, { deployment: CompiledDeployment; tenantId: string; groups: CompiledDeploymentProfile['groups'][number][]; efforts: Set<string>; batch: boolean }>();
    for (const group of this.#byId.values()) {
      if (!group.group.enabled) continue;
      const approval = APPROVED_GROUPS.get(group);
      if (approval === undefined) continue;
      const operation = singleWireOperation(group.group);
      for (const { binding: { deployment } } of approval.members) {
        const entry = profiles.get(deployment.deploymentId)
          ?? { deployment, tenantId: group.tenantId, groups: [], efforts: new Set<string>(), batch: false };
        entry.groups.push(Object.freeze({ groupId: group.group.groupId, publicModelId: group.group.publicModelId, clientDialectId: group.group.clientDialectId, addressable: group.group.addressable !== false }));
        const deploymentOperation = deployment.operations.find((candidate) => candidate.operationId === operation.operationId);
        for (const effort of deploymentEfforts(approval, operation, deployment, deploymentOperation)) entry.efforts.add(effort);
        entry.batch ||= deploymentOperation !== undefined && nativeBatchCapability(deployment, deploymentOperation, this.#ports.nativeBatch)?.status === 'supported';
        profiles.set(deployment.deploymentId, entry);
      }
    }
    return Object.freeze([...profiles.values()].map(({ deployment, tenantId, groups, efforts, batch }) => Object.freeze({
      deploymentId: deployment.deploymentId,
      providerId: deployment.providerId,
      providerApiId: deployment.providerApiId,
      endpointId: deployment.endpointId,
      upstreamModelId: deployment.upstreamModelId,
      ready: this.#discoverable(context, tenantId, deployment),
      ...(deployment.limits.contextWindowTokens === undefined ? {} : { contextWindowTokens: deployment.limits.contextWindowTokens }),
      ...(deployment.limits.maxOutputTokens === undefined ? {} : { maxOutputTokens: deployment.limits.maxOutputTokens }),
      reasoningEfforts: Object.freeze([...efforts]),
      nativeBatch: batch,
      groups: Object.freeze(groups),
    })));
  }

  #batchCapabilities(groups: readonly CompiledPublicGroup[], enabled: boolean, modelGroup?: CompiledModelGroup): readonly CompiledBatchCapability[] {
    const candidates: CompiledBatchCapability[] = [];
    for (const group of groups) {
      const context: CredentialContext | undefined = modelGroup === undefined ? undefined : modelGroupProviderContext(modelGroup, group, {});
      for (const { binding: { deployment } } of this.#approval(group).members) {
        if (!providerAllowed(context?.providerConfinement, deployment.providerId)) continue;
        const operation = deployment.operations.find((entry) => entry.operationId === singleWireOperation(group.group).operationId);
        if (operation === undefined) continue;
        const capability = nativeBatchCapability(deployment, operation, this.#ports.nativeBatch);
        if (capability === undefined) continue;
        let unavailableReason = capability.unavailableReason;
        if (!enabled || !group.group.enabled) unavailableReason = 'disabled';
        if (unavailableReason === undefined) {
          const identity = { tenantId: group.tenantId, deployment };
          if (this.#ports.authentication.isReady(identity) !== true) unavailableReason = 'credentials-unavailable';
          else if (nativeBatchOrigin(deployment, resolveCompiledEndpoint(identity, this.#ports.slotResolver), this.#ports.nativeBatch) === undefined) {
            unavailableReason = 'batch-configuration-unavailable';
          }
        }
        candidates.push(Object.freeze({ ...capability, available: unavailableReason === undefined, ...(unavailableReason === undefined ? {} : { unavailableReason }) }));
      }
    }
    // A public operation is usable if any admitted candidate can serve it. An
    // unverified alternative never turns a reviewed unsupported route runnable.
    const operations = [...new Set(candidates.map((candidate) => candidate.operation))];
    return Object.freeze(operations.map((operation) => {
      const matches = candidates.filter((candidate) => candidate.operation === operation);
      return matches.find((candidate) => candidate.available)
        ?? matches.find((candidate) => candidate.status === 'supported')
        ?? matches.find((candidate) => candidate.status === 'unverified')
        ?? matches[0]!;
    }));
  }

  modelGroups(scope?: CompiledDiscoveryContext): readonly CompiledModelGroupInventory[] {
    const context = scope === undefined ? undefined : snapshotCallCredentials(scope);
    // One readiness memo per router: a candidate Group another router owns asks its own ports.
    const memos = new Map<object, DiscoverableMemo>();
    const memoFor = (owner: object): DiscoverableMemo => memos.get(owner) ?? memos.set(owner, new Map()).get(owner)!;
    return Object.freeze(this.#modelGroups.map((handle) => {
      const configured = APPROVED_MODEL_GROUPS.get(handle)!;
      const availableMembers = (group: CompiledPublicGroup) => {
        const owner = this.#own(group);
        const layers = modelGroupProviderLayers(configured.modelGroup, configured.modelGroup.models.find((member) => member.modelId === group.group.canonicalModelId));
        return owner.#discoveryMembers(group, context, layers, memoFor(owner));
      };
      const approved = scopedRanking(configured, availableMembers);
      // Only a member some ranked slot can serve makes the group ready; an
      // unsendable reasoning-off member stays a candidate for admission alone.
      const servable = approved.efforts === undefined ? undefined : new Set(approved.efforts.scored);
      const readiness = this.#inspectModelGroup({
        rankedModels: handle.enabled ? approved.selection.ranked.map((member) => member.modelId) : [],
        members: approved.dialect.candidates.map((candidate) => {
          const member = approved.modelGroup.models.find((entry) => entry.modelId === candidate.modelId);
          const layers = modelGroupProviderLayers(approved.modelGroup, member);
          const group = this.#candidateGroup(candidate.groupId)!;
          const providers = [...new Set(this.#approval(group).members.map(({ binding: { deployment } }) => deployment.providerId))]
            .filter((provider) => providerAllowed(layers, provider));
          return { ...candidate, providers };
        }),
      }, context);
      const readyModels = new Set(readiness.candidates.filter(({ available, modelId }) => available
        && (servable === undefined || servable.has(modelId))).map(({ modelId }) => modelId));
      const readyProfiles = new Map<CompiledPublicGroup, CompiledClientProfile>();
      const profileFor = groupClientProfile;
      for (const group of approved.candidates) {
        const modelId = group.group.canonicalModelId;
        if (!readyModels.has(modelId)) continue;
        const members = availableMembers(group);
        const profile = members.length === 0 ? undefined : profileFor(group, members);
        if (approved.efforts?.disabledOnly.includes(modelId) && !profile?.reasoningEfforts.includes('none')) readyModels.delete(modelId);
        else if (profile !== undefined) readyProfiles.set(group, profile);
      }
      const ready = approved.candidates.some(({ group }) => readyModels.has(group.canonicalModelId));
      const unavailableReason = approved.providerConfined ? 'no-ready-candidate' as const : !hasQualifyingMember(approved) ? 'no-qualifying-member' as const : ready ? undefined : 'no-ready-candidate' as const;
      return Object.freeze({
        ...modelGroupRoute(handle, approved, (group) => readyProfiles.get(group), availableMembers),
        available: unavailableReason === undefined,
        readyProviderIds: Object.freeze([...new Set(approved.dialect.candidates.flatMap((candidate) => {
          const group = this.#candidateGroup(candidate.groupId);
          const layers = modelGroupProviderLayers(approved.modelGroup, approved.modelGroup.models.find((member) => member.modelId === group?.group.canonicalModelId));
          if (group === undefined) return [];
          const owner = this.#own(group);
          return owner.#readyProviders(this.#reachableGroups(group), context, layers, memoFor(owner));
        }))].sort()),
        nativeBatch: this.#batchCapabilities(this.#rankedModelGroupCandidates(approved).filter((group) => !this.#owners.has(group)), handle.enabled, approved.modelGroup),
        ...(unavailableReason === undefined ? {} : { unavailableReason }),
        readiness,
      });
    }));
  }

  #admittedModelGroup(handle: CompiledPublicModelGroup, context?: CredentialContext): ApprovedModelGroup {
    const approved = APPROVED_MODEL_GROUPS.get(handle);
    if (approved === undefined || this.#byAddress.get(addressKey(handle)) !== handle) {
      throw new CompiledGroupError('execution requires a ModelGroup admitted by this compiled configuration');
    }
    if (!handle.enabled) throw new CompiledModelUnavailableError(`ModelGroup ${handle.modelGroupId} is disabled`);
    if (approved.providerConfined) {
      // Retain the actual first blocking trusted source before naming the authored router limit.
      assertProviderConfinement(context, approved.dialect.candidates.flatMap((candidate) => this.#approval(this.#candidateGroup(candidate.groupId)!).members
        .map((member) => member.binding.deployment)));
      throw new CompiledProviderConfinementError(`router ${handle.publicModelId} provider limit`);
    }
    if (!hasQualifyingMember(approved)) throw new CompiledModelUnavailableError(`ModelGroup ${handle.modelGroupId} has no qualifying member`);
    return approved;
  }

  #admitted(group: CompiledPublicGroup): CompiledPublicGroup {
    const admitted = this.#byId.get(group.group.groupId);
    const root = admitted === group ? admitted : undefined;
    if (root === undefined || APPROVED_GROUPS.get(root) === undefined) {
      throw new CompiledGroupError('execution requires a Group admitted by this compiled configuration');
    }
    // A handle returned by discovery is not an execution grant: state can be
    // replaced between listing and use, and disabled Groups always fail here.
    if (!root.group.enabled) throw new CompiledModelUnavailableError(`Group ${root.group.groupId} is disabled`);
    return root;
  }

  #approval(group: CompiledPublicGroup): ApprovedCompiledGroup {
    const approved = APPROVED_GROUPS.get(group);
    if (approved === undefined) throw new CompiledGroupError('execution requires a sealed compiled Group');
    return approved;
  }

  #publicRequestBehavior(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): RequestBehaviorAdmission {
    const approved = this.#approval(group);
    const admissions: RequestBehaviorAdmission[] = [];
    let refusal: unknown;
    for (const member of approved.members) {
      const operation = member.binding.deployment.operations.find((candidate) => candidate.operationId === slice.operationId);
      if (operation === undefined) throw new CompiledGroupError('admitted member operation is missing');
      try {
        admissions.push(assertRequestBehavior(group, slice, approved, member, request, operation.effectiveBehaviorBindings.filter((binding) => slice.effectiveBehaviorBindings.some((ceiling) => ceiling.behaviorContractId === binding.behaviorContractId))));
      } catch (error) {
        if (!admissionRefusal(error)) throw error;
        refusal ??= error;
      }
    }
    if (admissions.length === 0) throw refusal ?? unsupportedRequestError('No member admits the whole request');
    // Only common transformations belong to public preparation. Alternative
    // members own their additional transformations and disclosures at selection.
    return {
      dropped: admissions[0]!.dropped.filter((parameter) => admissions.every((entry) => entry.dropped.includes(parameter))),
      approximated: admissions[0]!.approximated.filter((loss) => admissions.every((entry) => entry.approximated.some((candidate) => sameJson(candidate, loss)))),
    };
  }

  #preparedRequest(group: CompiledPublicGroup, request: CanonicalResponseRequest): CanonicalResponseRequest {
    const slice = singleWireOperation(group.group);
    const adopted = adoptCarriedReasoning(group, slice, request);
    const asserted = carryRequestAdmission(request, assertedRequest(group, slice, adopted.request));
    if (!REASONING_CONTROL_ORIGIN.has(asserted) && hasReasoningControl(request)) REASONING_CONTROL_ORIGIN.set(asserted, 'client');
    const approval = this.#approval(group);
    const prepare = (input: CanonicalResponseRequest, declaredDegradations: readonly FidelityDegradation[]) => {
      try {
        return approval.projection.prepareCanonicalRequest({ tenantId: group.tenantId, group: group.group, operation: slice, request: input, declaredDegradations });
      } catch (error) {
        if (error instanceof WireParseError) throw requestError('public request is invalid');
        if (error instanceof FidelityError) throw new FidelityError(error.issues, 'request', { cause: error });
        throw error;
      }
    };
    // The Messages codec must verify its original envelope before projecting
    // a hosted declaration or result, even for a Messages-speaking provider.
    const searchEnvelope = group.group.clientDialectId === 'anthropic.messages' && searchDecision(group, slice, asserted) !== undefined
      && (asserted.tools?.some((tool) => tool.type === 'web_search')
        || (Array.isArray(asserted.input) && asserted.input.some((item) => item.type === 'web_search_call')));
    // Native server-side fallback requires the original Messages envelope.
    // Translating search would discard its target list or its credit token.
    if (searchEnvelope && compiledAnthropicFallbackIntent(asserted, {
      clientDialectId: group.group.clientDialectId, requestContractId: group.group.projectionContract.requestContractId,
    }) !== undefined) throw unsupportedRequestError('Native fallback cannot preserve translated search', 'web-search-unsupported');
    const verified = searchEnvelope ? prepare(asserted, []) : undefined;
    let source = verified === undefined ? asserted : 'degradations' in verified ? verified.request : verified;
    // Canonicalisation checks exhaustion and deducts past calls for visible
    // history. With the signed blocks restored, the provider sees the
    // calls. Reducing the limit too would change the signed declaration.
    if (verified !== undefined && asserted.tools && signedSearch(asserted)
      && slice.providerDialectId === 'anthropic.messages') {
      source = { ...source, tools: asserted.tools };
    }
    carrySearches(asserted, source);
    const projectedTools = projectUnsupportedToolFamilies(group, slice, source);
    const carried = gateCarriedReasoning(group, slice, projectedTools.request);
    const dropped = dropForeignReasoningState(group, slice, carried.request, DEFAULTED_FIDELITY.has(asserted));
    const projectedReasoning = { request: dropped.request, degradations: [...adopted.degradations, ...carried.degradations, ...dropped.degradations] };
    const admitted = carryRequestAdmission(asserted, projectedReasoning.request);
    if (projectedTools.degradations.length > 0) PROJECTION_DEGRADATIONS.set(admitted, projectedTools.degradations);
    assertProviderContinuationMetadata(admitted);
    let behavior: RequestBehaviorAdmission;
    try {
      assertRoundtripToolControls(group, slice, admitted);
      // This has to precede projection preparation and route construction: a
      // Group may deliberately narrow a provider's broader behavior/domain.
      behavior = this.#publicRequestBehavior(group, slice, admitted);
    } catch (error) {
      throw callerToolPosition(error, request, admitted);
    }
    const result = verified === undefined ? prepare(admitted, behavior.approximated)
      : 'degradations' in verified ? { ...verified, request: admitted } : admitted;
    // The drop runs after canonicalization: a native-preserved envelope is
    // fingerprinted against the request the codec parsed, so removing a
    // control before that check would read as tampering.
    const withoutUnbound = dropUnboundControls(slice, 'degradations' in result ? result.request : result, behavior.dropped);
    // The public ceiling may reject a pin, but only a selected member may
    // perform it and own its disclosure. A Group union is not that member.
    const pinned = translatedStateless(group, slice, withoutCarriedOrigins(withoutManualMode(slice, withoutUnbound.request)));
    const declared = [
      ...projectedTools.degradations,
      ...projectedReasoning.degradations,
      ...withoutUnbound.degradations,
      ...('degradations' in result ? result.degradations : []),
    ];
    const prepared = carryRequestAdmission(admitted, pinned);
    if (request.reasoning != null) REQUESTED_REASONING.set(prepared, reasoningSettings(request));
    if (prepared.fidelity !== admitted.fidelity) {
      throw new CompiledGroupError(`Projection ${approval.projection.implementationId} changed the admitted fidelity policy`);
    }
    assertCanonicalResponseRequest(prepared);
    if (declared.length > 0) {
      if (prepared.fidelity === 'strict') {
        // A reshaped tool is the change the caller can make: send it at best
        // effort, or leave the tool out.
        const reshaped = projectedTools.projected;
        if (reshaped !== undefined) {
          throw unsupportedToolError(`Group ${group.group.groupId} reshapes tool ${reshaped.index} only at best effort`, 'tool-requires-best-effort', reshaped.index, reshaped.tool);
        }
        throw degradationRefusal(declared);
      }
      const unadmitted = declared.filter((degradation) => !admittedDegradation(slice.fidelityAdmission, degradation));
      if (unadmitted.length > 0) throw degradationRefusal(unadmitted);
      PROJECTION_DEGRADATIONS.set(prepared, Object.freeze([...declared]));
    }
    const projectionOmissions = 'degradations' in result ? result.projectionOmissions ?? [] : [];
    if (projectionOmissions.length > 0) {
      const projection = group.group.projectionContract;
      const echo = admitted.extensions?.['tokedex.chat-public']?.['unsignedReasoningEcho'] === true;
      if (projection.clientDialectId !== 'openai.chat-completions'
        || slice.providerDialectId === projection.clientDialectId
        || !projection.requestInputOmissions?.includes('chat.unsigned-reasoning-echo')
        || !echo
        || projectionOmissions.length !== 1
        || projectionOmissions.some((loss) => loss.code !== 'provider.degradation.chat.reasoning_echo_omitted'
          || loss.path !== '$.messages' || loss.action !== 'omit' || loss.source !== 'chat.unsigned-reasoning-echo')) {
        throw new CompiledGroupError('projection declared an unreviewed request omission');
      }
      REQUEST_PROJECTION_OMISSIONS.set(prepared, deepFreeze(structuredClone(projectionOmissions)));
    }
    return prepared;
  }

  // A Group offers a fallback some member offers; a request that uses it
  // goes only through a member that offers it itself.
  #memberFallback(group: CompiledPublicGroup, member: CompiledGroupMember): ReturnType<typeof memberProviderManagedFallback> {
    const approved = this.#approval(group);
    const operation = member.binding.deployment.operations.find((candidate) => candidate.operationId === singleWireOperation(group.group).operationId);
    if (operation === undefined) throw new CompiledGroupError('admitted member operation is missing');
    return memberProviderManagedFallback(operation.effectiveBehaviorBindings, { contracts: approved.behaviorContracts, domains: approved.parameterDomains });
  }

  #namedFallbackAdmission(root: CompiledPublicGroup, request: CanonicalResponseRequest, context: CompiledExecutionContext, modelGroup?: ApprovedModelGroup): NamedFallbackPlan | undefined {
    if (singleWireOperation(root.group).providerDialectId !== 'anthropic.messages' || root.group.clientDialectId !== 'anthropic.messages') return undefined;
    const association = Object.freeze({ clientDialectId: root.group.clientDialectId, requestContractId: singleWireOperation(root.group).requestContractId });
    const intent = compiledAnthropicFallbackIntent(request, association);
    if (intent === undefined || intent.kind === 'named' && intent.targets.length === 0) return undefined;
    // An opaque provider-default target set cannot prove confinement.
    if (intent.kind === 'default' && context.providerConfinement?.length) throw new CompiledProviderConfinementError(context.providerConfinement[0]!.source);
    const capabilityRefusal = requestCapabilityRefusal(root, singleWireOperation(root.group), request);
    // Provider-default delegation has no sealed target set to narrow.
    if (capabilityRefusal !== undefined && intent.kind === 'default') throw capabilityRefusal;
    const filtered = modelGroup?.tree.strategy.pipeline.some((step) => 'filter' in step) === true;
    const qualifying = new Set(modelGroup?.selection.ranked.map((member) => member.modelId));
    const excludesMember = modelGroup?.modelGroup.models.some((member) => !qualifying.has(member.modelId)) === true;
    if (intent.kind !== 'named') {
      if (intent.kind === 'default' && context.exposureScope?.kind !== 'unrestricted') throw new CompiledTargetPermissionError('$.fallbacks');
      if (intent.kind === 'default' && (filtered || excludesMember)) throw new FidelityError([{ path: '$.fallbacks', feature: `ModelGroup ${modelGroup!.modelGroup.publicModelId} strategy ${filtered ? 'has a filter' : 'excludes a member'}; provider-default delegation cannot enforce it`, fidelity: 'unsupported' }], 'request');
      const passedOver = new Set<CompiledAdapterBinding>();
      const unreviewed = () => new FidelityError([{ path: '$.fallbacks', feature: 'provider-managed default policy is not reviewed for this dispatch', fidelity: 'unsupported' }], 'request');
      const members = this.#reachableGroups(root).flatMap((group) => this.#capableMembers(group, request).filter((member) => this.#dispatchable(context, group.tenantId, member.binding.deployment)).flatMap((member) => {
        const primary = member.binding.deployment;
        if (intent.kind === 'default' && !this.#approval(group).providerManagedFallback.defaultEnabled) throw unreviewed();
        if (intent.kind === 'default' && !this.#memberFallback(group, member).defaultEnabled) {
          passedOver.add(member.binding);
          return [];
        }
        // A default or credited fallback serves a model the request does not name, so no reviewed fact covers its stop.
        if (stopSequences(request).length > 0) throw fallbackStopRefusal();
        const analysis = analyzeAnthropicRequest({ ...request, model: primary.upstreamModelId }, ANTHROPIC_MESSAGES_PROFILE, 'strict', deploymentMessagesWire(primary));
        if (analysis.fidelity === 'unsupported') throw new FidelityError([{ path: '$.fallbacks', feature: 'protected native request requires unmodified primary controls', fidelity: 'unsupported' }], 'request');
        return [Object.freeze({ primary: member.binding, targets: Object.freeze([]), kind: intent.kind })];
      }));
      if (intent.kind === 'default' && members.length === 0) throw unreviewed();
      return Object.freeze({ kind: intent.kind, capability: nativeRequestPreservationCapability(request)!, association, targets: Object.freeze([]), members: Object.freeze(members), targetGroups: new Map(), ...(passedOver.size === 0 ? {} : { passedOver }) });
    }
    const scope = context.exposureScope;
    const grants = scope?.kind === 'models' ? new Set(scope.publicModelIds) : undefined;
    const refuse = (index: number, suffix = '.model'): never => { throw new FidelityError([{ path: `$.fallbacks[${index}]${suffix}`, feature: 'native fallback target is outside admitted authority or capability', fidelity: 'unsupported' }], 'request'); };
    const groups = [...this.#byId.values()].filter((group) => group.tenantId === root.tenantId && group.group.enabled && group.group.clientDialectId === root.group.clientDialectId && singleWireOperation(group.group).providerDialectId === 'anthropic.messages');
    const targetBindings = [...new Map(groups.flatMap((group) => this.#approval(group).members).filter((member) => member.binding.deployment.enabled).map((member) => [member.deploymentId, member.binding])).values()];
    const permittedGroup = (binding: CompiledAdapterBinding): CompiledPublicGroup | undefined => {
      if (scope === undefined) return undefined;
      return [...this.#byAddress.values()].flatMap((exposure) => {
        const address = exposure instanceof CompiledPublicGroup ? exposure.group : exposure;
        if (exposure.tenantId !== root.tenantId || address.clientDialectId !== root.group.clientDialectId || (grants !== undefined && !grants.has(address.publicModelId))) return [];
        // A ModelGroup grant admits its engine walk, not a separate raw endpoint.
        const exposed = exposure instanceof CompiledPublicGroup ? [exposure] : [];
        return exposed.filter((group) => group.group.enabled
          && group.group.clientDialectId === root.group.clientDialectId
          && singleWireOperation(group.group).nativeOperationId === singleWireOperation(root.group).nativeOperationId
          && singleWireOperation(group.group).requestContractId === singleWireOperation(root.group).requestContractId
          && singleWireOperation(group.group).replayContractId === singleWireOperation(root.group).replayContractId
          && this.#approval(group).members.some((member) => member.binding === binding));
      }).sort((left, right) => left.group.groupId.localeCompare(right.group.groupId))[0];
    };
    const targetGroups = new Map<CompiledAdapterBinding, CompiledPublicGroup>();
    // A member whose own targets lack a requested one is passed over; the
    // request is refused only when no member offers every target it names.
    const notOffered = Symbol('member does not offer the target');
    let unofferedIndex: number | undefined;
    // A member whose chain has a model that would end its answer at a stop in
    // its reasoning is passed over; with no other member the stop is refused.
    const keepsStop = (operation: StopEmulationOperation | undefined) => operation !== undefined && !emulatesStopSequences(operation);
    const stopped = stopSequences(request).length > 0;
    const stopNotKept = Symbol('chain cannot keep the stop');
    let stopRefused = false;
    const passedOver = new Set<CompiledAdapterBinding>();
    const members = this.#reachableGroups(root).flatMap((group) => this.#capableMembers(group, request).filter((member) => this.#dispatchable(context, group.tenantId, member.binding.deployment)).flatMap((member) => {
     try {
      const offered = this.#memberFallback(group, member).targetModelIds;
      const primary = member.binding.deployment;
      if (stopped && !keepsStop(primary.operations.find((operation) => operation.operationId === singleWireOperation(group.group).operationId))) throw stopNotKept;
      const primaryAnalysis = analyzeAnthropicRequest({ ...request, model: primary.upstreamModelId }, ANTHROPIC_MESSAGES_PROFILE, 'strict', deploymentMessagesWire(primary));
      if (primaryAnalysis.fidelity === 'unsupported') throw new FidelityError([{ path: '$.fallbacks', feature: 'native fallback chain requires an unmodified admitted primary request', fidelity: 'unsupported' }], 'request');
      const seen = new Set<string>([primary.upstreamModelId]);
      const targets = intent.targets.map((target, index) => {
        const matches = targetBindings.filter(({ deployment }) => deployment.upstreamModelId === target.model
          && deployment.providerApiId === primary.providerApiId && deployment.providerApiOrigin === primary.providerApiOrigin
          && deployment.providerTenantId === primary.providerTenantId
          && canonicalJson(deployment.slotResolverRefs ?? null) === canonicalJson(primary.slotResolverRefs ?? null)
          && deployment.credentialResolverRef.kind === primary.credentialResolverRef.kind
          && deployment.credentialResolverRef.reference === primary.credentialResolverRef.reference
          && groups.some((candidate) => singleWireOperation(candidate.group).nativeOperationId === singleWireOperation(group.group).nativeOperationId
            && singleWireOperation(candidate.group).requestContractId === singleWireOperation(group.group).requestContractId
            && singleWireOperation(candidate.group).replayContractId === singleWireOperation(group.group).replayContractId
            && this.#approval(candidate).members.some((entry) => entry.binding.deployment.deploymentId === deployment.deploymentId)));
        // A member that does not offer this target, or has no deployment of
        // its own serving that name (another ProviderAPI may serve the same
        // model under it), is passed over: the request is refused only when
        // no member can serve it. A target the caller may not reach is still
        // refused as such, and an ambiguous match, origin, account, grant and
        // target checks below still apply to any serving chain.
        const named = targetBindings.filter(({ deployment }) => deployment.upstreamModelId === target.model);
        if (matches.length === 0 || !named.some(({ deployment }) => offered.includes(deployment.modelId))) {
          if (named.length > 0 && named.every((candidate) => permittedGroup(candidate) === undefined)) throw new CompiledTargetPermissionError(`$.fallbacks[${index}].model`);
          unofferedIndex ??= index;
          throw notOffered;
        }
        if (matches.length !== 1) refuse(index);
        const binding = matches[0]!;
        const deployment = binding.deployment;
        const permitted = permittedGroup(binding);
        if (permitted === undefined) throw new CompiledTargetPermissionError(`$.fallbacks[${index}].model`);
        if (modelGroup !== undefined && !qualifying.has(deployment.modelId)
          && (filtered || modelGroup.modelGroup.models.some((member) => member.modelId === deployment.modelId))) {
          throw new FidelityError([{ path: `$.fallbacks[${index}].model`, feature: `Native fallback target ${target.model}: ModelGroup ${modelGroup!.modelGroup.publicModelId} strategy excludes it`, fidelity: 'unsupported' }], 'request');
        }
        targetGroups.set(binding, permitted);
        if (this.#approval(group).providerManagedFallback.targetModelIds.includes(deployment.modelId) && !offered.includes(deployment.modelId)) {
          unofferedIndex ??= index;
          throw notOffered;
        }
        if (seen.has(deployment.upstreamModelId) || !this.#approval(group).providerManagedFallback.targetModelIds.includes(deployment.modelId)
          || deployment.providerApiId !== primary.providerApiId || deployment.providerApiOrigin !== primary.providerApiOrigin
          || deployment.providerTenantId !== primary.providerTenantId
          || canonicalJson(deployment.slotResolverRefs ?? null) !== canonicalJson(primary.slotResolverRefs ?? null)
          || deployment.credentialResolverRef.kind !== primary.credentialResolverRef.kind
          || deployment.credentialResolverRef.reference !== primary.credentialResolverRef.reference) refuse(index);
        seen.add(deployment.upstreamModelId);
        const targetGroup = groups.find((candidate) => this.#approval(candidate).members.some((entry) => entry.binding === binding)
          && singleWireOperation(candidate.group).nativeOperationId === singleWireOperation(group.group).nativeOperationId
          && singleWireOperation(candidate.group).requestContractId === singleWireOperation(group.group).requestContractId
          && singleWireOperation(candidate.group).replayContractId === singleWireOperation(group.group).replayContractId);
        if (targetGroup === undefined) refuse(index);
        const effective = analyzeCompiledAnthropicFallbackRequest(request, association, index, {
          model: primary.upstreamModelId,
          ...(primary.limits.maxOutputTokens === undefined ? {} : { ceiling: primary.limits.maxOutputTokens }),
          messagesWire: deploymentMessagesWire(primary),
        });
        approvedCompiledRequestGuard(binding, singleWireOperation(targetGroup!.group).operationId)(effective);
        if (exceedsDeploymentOutputMaximum(effective, deployment)) refuse(index, '.max_tokens');
        if (!this.#memberAdmits(targetGroup!, { deploymentId: deployment.deploymentId, binding }, effective)) {
          if (capabilityRefusal !== undefined) throw capabilityRefusal;
          refuse(index);
        }
        const analysis = analyzeAnthropicRequest(effective, ANTHROPIC_MESSAGES_PROFILE, 'strict', deploymentMessagesWire(deployment));
        if (analysis.fidelity === 'unsupported') {
          const issue = analysis.issues.find((entry) => entry.fidelity === 'unsupported');
          const suffix = issue?.path.startsWith('$.reasoning') === true ? '.thinking' : issue?.path.startsWith('$.text') === true ? '.output_config' : '';
          refuse(index, suffix);
        }
        const maximum = effective.maxOutputTokens ?? deployment.limits.maxOutputTokens;
        if (effective.reasoning?.budgetTokens != null && (maximum === undefined || effective.reasoning.budgetTokens >= maximum)) refuse(index, '.thinking.budget_tokens');
        // A chain cannot inherit a candidate's permissive approximation or
        // drop signed state/control to make an otherwise invalid target fit.
        // The effective clone has no native per-message effort evidence.
        // Check both the public ceiling and the exact selected target operation.
        const targetOperation = deployment.operations.find((operation) => operation.operationId === singleWireOperation(targetGroup!.group).operationId);
        if (stopped && !keepsStop(targetOperation)) throw stopNotKept;
        if (hasCompiledAnthropicMessageEffort(request)) {
          const approved = this.#approval(targetGroup!);
          if (targetOperation === undefined || evaluateMemberBehavior(
            [{ capabilityId: 'reasoning.per-message-effort', parameters: [] }],
            singleWireOperation(targetGroup!.group).effectiveBehaviorBindings, targetOperation.effectiveBehaviorBindings,
            approved.behaviorContracts, approved.parameterDomains, {}, targetOperation.operationId,
          ).some((result) => result.kind !== 'supported')) refuse(index);
        }
        this.#preparedRequest(targetGroup!, carryRequestAdmission(request, { ...effective, model: targetGroup!.group.publicModelId, fidelity: 'strict' }));
        const targetContext = modelGroup === undefined ? context : modelGroupProviderContext(modelGroup.modelGroup, targetGroup!, context);
        assertProviderConfinement(targetContext, [deployment]);
        if (!this.#dispatchable(targetContext, root.tenantId, deployment)) refuse(index);
        return binding;
      });
      return [Object.freeze({ primary: member.binding, targets: Object.freeze(targets) })];
     } catch (error) {
      if (error === notOffered || error === stopNotKept) {
        if (error === stopNotKept) stopRefused = true;
        passedOver.add(member.binding);
        return [];
      }
      throw error;
     }
    }));
    if (members.length === 0 && stopRefused) throw fallbackStopRefusal();
    if (members.length === 0 && unofferedIndex !== undefined) refuse(unofferedIndex);
    return Object.freeze({ kind: 'named', capability: nativeRequestPreservationCapability(request)!, association, targets: intent.targets, members: Object.freeze(members), targetGroups, ...(passedOver.size === 0 ? {} : { passedOver }) });
  }

  async #assertContinuation(group: CompiledPublicGroup, request: CanonicalResponseRequest, context: CompiledExecutionContext, scope: ModelGroupScope | undefined, unleasedEligible: boolean, ownedLossPoint: boolean): Promise<'leased' | 'unleased' | 'partial-hit'> {
    const references = [
      ...continuationLookupReferences(request),
      ...(context.lookupReferences ?? []),
    ];
    const leases = references.length === 0 ? [] : await routerContinuationStore((scope?.router ?? this).#ports.continuationStore, scope?.handle).resolve(
      continuationLookup(context.ownerKey, scope === undefined ? continuationNamespace(group, singleWireOperation(group.group)) : modelGroupNamespace(scope.handle), references),
    );
    // A lease pins its turn to the deployment that served it: one on a
    // provider this call excludes is refused as the exclusion, never moved to
    // another host the Group also has.
    if ((context.excludedProviders !== undefined || context.providerConfinement !== undefined) && leases.length > 0) {
      const members = new Map(this.#reachableGroups(group).flatMap((reached) => this.#approval(reached).members.map((member) => [member.deploymentId, member.binding.deployment] as const)));
      for (const lease of leases) {
        const deployment = members.get((lease.nativeWitness?.dispatchTarget ?? lease.target).originDeploymentId);
        if (context.providerConfinement?.length && deployment === undefined) throw new CompiledProviderConfinementError(context.providerConfinement[0]!.source);
        if (deployment !== undefined) assertProviderConfinement(context, [deployment]);
        if (deployment !== undefined && excludesProvider(context, deployment)) {
          throw new CompiledProviderExcludedError({ foreignMember: scope !== undefined && group.tenantId !== scope.router.#identity.tenantId });
        }
      }
    }
    const credentials = (context as CredentialContext)[REQUEST_CREDENTIALS];
    const pin = await this.#continuationCredentialPin(group, leases, context, context.requiredServingReceipt);
    if (pin !== undefined && credentials !== undefined) credentials.continuation = pin;
    if (references.length === 0) return 'leased';
    if (unleasedEligible && leases.length === 0) return 'unleased';
    if (ownedLossPoint && lossPointReplay(group) && leases.length === 0 && references.every((reference) => reference.key.type === 'tool_call')) return 'leased';
    if (ownedLossPoint) throw new CompiledGroupError('owned loss-point public references require an empty lookup', { kind: 'UnsupportedRequest', publicReason: 'continuation-state-unavailable' });
    const missing = references.filter((reference) => !leases.some((lease) => (
      lease.keys.some((key) => continuationKeyId(key) === continuationKeyId(reference.key))
    )));
    if (missing.length === 0) return 'leased';
    // Gemini accepts a turn in which one call is signed. The leased calls go
    // with their restored signatures, and best effort puts Gemini's
    // placeholder on a turn whose first call is unsigned, so it goes on
    // pinned to the leases that resolved.
    if (scope === undefined && lossPointReplay(group) && request.fidelity === 'best_effort' && missing.length < references.length
      && missing.every((reference) => reference.key.type === 'tool_call')) return 'partial-hit';
    if (missing[0]!.key.type === 'tool_call') throw new CompiledGroupError('tool result continuation state is unavailable', {
      kind: 'UnsupportedRequest', publicReason: 'continuation-state-unavailable',
    });
    throw new CompiledGroupError(`continuation lease is missing for ${missing[0]!.path}`, { kind: 'NotFound' });
  }

  /** Reconcile the owner-scoped lease and receipt before selecting any dispatch route. */
  async #continuationCredentialPin(
    group: CompiledPublicGroup,
    leases: readonly ProviderContinuationLease[],
    context: CredentialContext,
    receipt?: CompiledServingReceipt,
  ): Promise<ContinuationCredentialPin | undefined> {
    const targets = leases.map(leaseCredentialPin);
    const receiptTarget = receipt === undefined || receipt.kind === 'provider-managed' ? undefined : receipt.serving;
    if (receiptTarget !== undefined) targets.push(receiptTarget);
    if (targets.length === 0) return undefined;
    const members = new Map(this.#reachableGroups(group).flatMap((reached) => this.#approval(reached).members.map((member) => [member.deploymentId, { tenantId: reached.tenantId, deployment: member.binding.deployment }] as const)));
    const unavailable = (): never => {
      if (leases.length === 0 && receiptTarget !== undefined) {
        throw new CompiledGroupError('compiled continuation target credential is unavailable', { kind: 'NotFound' });
      }
      throw affinityRefusal('router.continuation.affinity_unavailable', '$', 'The credential that served this continuation is unavailable.');
    };
    let pin: ContinuationCredentialPin | undefined;
    for (const target of targets) {
      const member = members.get(target.deploymentId);
      const tracked = member !== undefined && this.#tracksCredentialAffinity(member.tenantId, member.deployment);
      if (!tracked) {
        if (target.credentialAffinity !== undefined) unavailable();
        if (target !== receiptTarget && member !== undefined && this.#pooled(context, member.tenantId, member.deployment)) {
          throw affinityRefusal('router.continuation.affinity_unavailable', '$', 'The leased target has several provider keys and the lease names none.');
        }
      } else {
        pin ??= target;
      }
    }
    if (pin === undefined) return undefined;
    if (targets.some((target) => !sameCredentialPin(pin, target))) {
      throw affinityRefusal('router.continuation.affinity_conflict', '$', 'Continuation records name different provider deployments or credentials.');
    }
    const member = members.get(pin.deploymentId)!;
    if (!this.#dispatchable(context, member.tenantId, member.deployment)) unavailable();
    const listing = this.#requestCandidates(context, member.tenantId, member.deployment);
    const { deploymentId, credentialAffinity } = pin;
    if (credentialAffinity === undefined) {
      if (listing?.pooled === true) unavailable();
      return { deploymentId };
    }
    for (const candidate of listing?.candidates ?? []) {
      if (candidate.enabled && await keyAffinity(member.deployment, candidate) === credentialAffinity) {
        return { deploymentId, credentialAffinity, candidateId: candidate.candidateId };
      }
    }
    return unavailable();
  }

  #servingReceipt(root: CompiledPublicGroup, serving: CompiledPublicGroup, deploymentId: string, modelGroup?: CompiledPublicModelGroup, selection?: CompiledServingSelection): CompiledDeploymentServingReceipt {
    return deepFreeze({
      authority: {
        tenantId: modelGroup?.tenantId ?? root.tenantId,
        configurationRevision: modelGroup?.configurationRevision ?? root.configurationRevision,
        configurationContentDigest: modelGroup?.configurationContentDigest ?? root.configurationContentDigest,
      },
      root: {
        groupId: root.group.groupId,
        clientDialectId: root.group.clientDialectId,
        publicModelId: modelGroup?.publicModelId ?? root.group.publicModelId,
      },
      serving: {
        ...(modelGroup === undefined ? {} : { modelGroupId: modelGroup.modelGroupId }),
        groupId: serving.group.groupId,
        deploymentId,
        ...(selection === undefined ? {} : { selection }),
      },
    });
  }

  #nativeFallbackSession(root: CompiledPublicGroup, current: CompiledPublicGroup, context: CompiledExecutionContext, scope: ModelGroupScope | undefined, namedFallbackPlan: NamedFallbackPlan | undefined, nativeWitness: NativeFallbackWitness | undefined): NamedFallbackObservationSession | undefined {
    return namedFallbackPlan === undefined ? undefined : new NamedFallbackObservationSession(namedFallbackPlan.members, MAX_BUFFERED_STREAM_BYTES, undefined, {
      dispatchTarget: nativeWitness!.dispatchTarget,
      commit: async (observation: NamedFallbackTerminalObservation) => {
        const targetGroup = observation.serving === observation.member.primary ? current : observation.serving === undefined ? undefined : namedFallbackPlan.targetGroups.get(observation.serving);
        if (namedFallbackPlan.kind !== 'default' && targetGroup === undefined) throw new CompiledGroupError('native serving exposure is unavailable');
        const selection = this.#selectionReceipt(scope, namedFallbackPlan.kind === 'default' ? undefined : targetGroup!.group.canonicalModelId);
        const providerKey = (context as CredentialContext)[REQUEST_CREDENTIALS]?.signed.get(observation.member.primary.deployment.deploymentId)?.key;
        const receipt = deepFreeze({
          ...(namedFallbackPlan.kind === 'default' ? this.#providerManagedServingReceipt(root, current, observation, scope?.handle, selection) : this.#servingReceipt(root, targetGroup!, observation.serving!.deployment.deploymentId, scope?.handle, selection)),
          ...(providerKey === undefined ? {} : { providerKey }),
        });
        await context.beforeNativeContinuationCommit?.(structuredClone(observation.response), structuredClone(receipt));
        context.signal?.throwIfAborted();
        context.onServingReceipt?.(receipt);
        if (continuableTerminalResponse(observation.response)) await nativeWitness!.commit(observation);
      },
    });
  }


  #providerManagedServingReceipt(root: CompiledPublicGroup, dispatch: CompiledPublicGroup, observation: NamedFallbackTerminalObservation, modelGroup?: CompiledPublicModelGroup, selection?: CompiledServingSelection): CompiledProviderManagedServingReceipt {
    const base = this.#servingReceipt(root, dispatch, observation.dispatchTarget.originDeploymentId, modelGroup);
    if (!this.#approval(dispatch).providerManagedFallback.defaultEnabled || observation.member.kind !== 'default') throw new CompiledGroupError('provider-managed serving policy is unavailable');
    return deepFreeze({ kind: 'provider-managed', authority: base.authority, root: base.root,
      dispatch: { groupId: dispatch.group.groupId, deploymentId: observation.dispatchTarget.originDeploymentId, ...(modelGroup === undefined ? {} : { modelGroupId: modelGroup.modelGroupId }) },
      serving: { provider: 'anthropic', model: observation.servingModel, ...(selection === undefined ? {} : { selection }) },
    });
  }

  #providerManagedReceiptDispatch(root: CompiledPublicGroup, receipt: CompiledProviderManagedServingReceipt): CompiledPublicGroup {
    const dispatch = this.#byId.get(receipt.dispatch.groupId);
    const primary = dispatch === undefined ? undefined : this.#approval(dispatch).members.find((member) => member.deploymentId === receipt.dispatch.deploymentId)?.binding;
    if (dispatch === undefined || primary === undefined || !this.#approval(dispatch).providerManagedFallback.defaultEnabled || !this.#reachableFrom(root, dispatch.group.groupId)
      || root.group.clientDialectId !== 'anthropic.messages' || receipt.serving.provider !== 'anthropic') throw new CompiledGroupError('provider-managed continuation receipt is outside current authority', { kind: 'NotFound' });
    return dispatch;
  }

  #reachableFrom(root: CompiledPublicGroup, targetGroupId: string): boolean {
    const owner = this.#owners.get(root);
    if (owner !== undefined) return owner.#reachableFrom(root, targetGroupId);
    const pending = [root.group.groupId];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const groupId = pending.pop()!;
      if (groupId === targetGroupId) return true;
      if (visited.has(groupId)) continue;
      visited.add(groupId);
      const current = this.#byId.get(groupId);
      if (current === undefined || !current.group.enabled) continue;
      for (const rule of current.group.routing.fallbackRules) pending.push(...rule.fallbackGroupIds);
    }
    return false;
  }

  #validateServingReceipt(root: CompiledPublicGroup, receipt: CompiledServingReceipt): CompiledPublicGroup {
    if (receipt.kind === 'provider-managed') {
      if (receipt.dispatch.modelGroupId !== undefined || receipt.authority.tenantId !== root.tenantId || receipt.authority.configurationRevision !== root.configurationRevision || receipt.authority.configurationContentDigest !== root.configurationContentDigest || canonicalStringify(receipt.root) !== canonicalStringify(this.#servingReceipt(root, root, receipt.dispatch.deploymentId).root)) throw new CompiledGroupError('provider-managed continuation receipt is outside addressed authority', { kind: 'NotFound' });
      return this.#providerManagedReceiptDispatch(root, receipt);
    }
    if (
      receipt.serving.modelGroupId !== undefined
      || receipt.authority.tenantId !== root.tenantId
      || receipt.authority.configurationRevision !== root.configurationRevision
      || receipt.authority.configurationContentDigest !== root.configurationContentDigest
      || receipt.root.groupId !== root.group.groupId
      || receipt.root.clientDialectId !== root.group.clientDialectId
      || receipt.root.clientDialectId !== root.group.clientDialectId
      || receipt.root.publicModelId !== root.group.publicModelId
    ) throw new CompiledGroupError('compiled native continuation receipt is outside the addressed authority', { kind: 'NotFound' });
    const serving = this.#byId.get(receipt.serving.groupId);
    if (
      serving === undefined
      || !serving.group.enabled
      || !this.#reachableFrom(root, serving.group.groupId)
      || !this.#approval(serving).members.some((member) => member.deploymentId === receipt.serving.deploymentId)
    ) throw new CompiledGroupError('compiled native continuation target is unavailable', { kind: 'NotFound' });
    return serving;
  }

  /** A ModelGroup receipt pins the candidate it names, and only through the ModelGroup that issued it. */
  #validateModelGroupReceipt(handle: CompiledPublicModelGroup, receipt: CompiledServingReceipt): { readonly candidate: CompiledPublicGroup; readonly serving: CompiledPublicGroup } {
    const approved = this.#admittedModelGroup(handle);
    if (receipt.serving.selection !== undefined) {
      let selection: CompiledServingSelection;
      try { selection = parseServingSelection(receipt.serving.selection); }
      catch { throw new CompiledGroupError('compiled continuation selection is malformed', { kind: 'NotFound' }); }
      if (selection.attempts.length > approved.modelGroup.models.length) throw new CompiledGroupError('compiled continuation selection trace is outside the ModelGroup', { kind: 'NotFound' });
      if (selection.position !== undefined && selection.position > approved.modelGroup.models.length) throw new CompiledGroupError('compiled continuation selection position is outside the ModelGroup', { kind: 'NotFound' });
    }
    if (receipt.kind === 'provider-managed') {
      const candidate = approved.candidates.find((entry) => entry.group.groupId === receipt.root.groupId);
      if (candidate === undefined || receipt.dispatch.modelGroupId !== handle.modelGroupId || receipt.authority.tenantId !== handle.tenantId || receipt.authority.configurationContentDigest !== handle.configurationContentDigest || receipt.authority.configurationRevision !== handle.configurationRevision || receipt.root.publicModelId !== handle.publicModelId || receipt.root.clientDialectId !== handle.clientDialectId) throw new CompiledGroupError('provider-managed continuation receipt is outside addressed ModelGroup', { kind: 'NotFound' });
      return { candidate, serving: this.#own(candidate).#providerManagedReceiptDispatch(candidate, receipt) };
    }
    if (
      receipt.serving.modelGroupId !== handle.modelGroupId
      || receipt.authority.tenantId !== handle.tenantId
      || receipt.authority.configurationRevision !== handle.configurationRevision
      || receipt.authority.configurationContentDigest !== handle.configurationContentDigest
      || receipt.root.clientDialectId !== handle.clientDialectId
      || receipt.root.publicModelId !== handle.publicModelId
    ) throw new CompiledGroupError('compiled native continuation receipt is outside the addressed authority', { kind: 'NotFound' });
    const candidate = approved.candidates.find((entry) => entry.group.groupId === receipt.root.groupId);
    const serving = (candidate === undefined ? this : this.#own(candidate)).#byId.get(receipt.serving.groupId);
    if (
      candidate === undefined
      || serving === undefined
      || !serving.group.enabled
      || !this.#reachableFrom(candidate, serving.group.groupId)
      || !this.#approval(serving).members.some((member) => member.deploymentId === receipt.serving.deploymentId)
    ) throw new CompiledGroupError('compiled native continuation target is unavailable', { kind: 'NotFound' });
    return { candidate, serving };
  }

  /** The Groups a candidate can serve through: itself and its same-model fallbacks. */
  #reachableGroups(root: CompiledPublicGroup): readonly CompiledPublicGroup[] {
    const owner = this.#owners.get(root);
    if (owner !== undefined) return owner.#reachableGroups(root);
    const reached: CompiledPublicGroup[] = [];
    const pending = [root.group.groupId];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const groupId = pending.pop()!;
      if (visited.has(groupId)) continue;
      visited.add(groupId);
      const current = this.#byId.get(groupId);
      if (current === undefined || !current.group.enabled) continue;
      reached.push(current);
      for (const rule of current.group.routing.fallbackRules) pending.push(...rule.fallbackGroupIds);
    }
    return reached;
  }

  // Native results supplied outside the gateway have no authenticated issuer.
  // Check the whole address before credential readiness or a retry can narrow
  // it to a different deployment. Protected results carry their own pin.
  #assertSearchOrigin(roots: readonly CompiledPublicGroup[], request: CanonicalResponseRequest, context: CredentialContext, modelGroup?: CompiledModelGroup): void {
    if (!hasRawSignedSearch(request)) return;
    const issuers = new Set<string>();
    for (const root of roots) {
      const scope = modelGroup === undefined ? context : modelGroupProviderContext(modelGroup, root, context);
      const transports = modelGroup === undefined
        ? [root, ...addressedGroupRoutes(root.group.routing).map(({ groupId }) => this.#byId.get(groupId)!)] : [root];
      for (const transport of transports) for (const group of this.#reachableGroups(transport)) {
        const slice = singleWireOperation(group.group);
        for (const { binding: { deployment } } of this.#approval(group).members) {
          if (!providerAllowed(scope.providerConfinement, deployment.providerId) || excludesProvider(scope, deployment)) continue;
          const operation = deployment.operations.find((entry) => entry.operationId === slice.operationId);
          // The caller may have omitted fidelity. The current turn's default
          // cannot tell us which deployment signed the previous one.
          if (operation?.providerDialectId !== 'anthropic.messages' || !searchGrant(group, operation.fidelityAdmission)) continue;
          issuers.add(deployment.deploymentId);
          if (issuers.size > 1) throw signedSearchRefusal();
        }
      }
    }
  }

  /** Whether a member's own provider wire can send every provider file reference the request carries. */
  #carriesFileReferences(group: CompiledPublicGroup, member: CompiledGroupMember, references: readonly RequestedFileReference[]): boolean {
    if (references.length === 0) return true;
    const deployment = member.binding.deployment;
    const operation = deployment.operations.find((candidate) => candidate.operationId === singleWireOperation(group.group).operationId);
    return operation !== undefined && references.every((reference) => carriesFileReference({ providerId: deployment.providerId, providerDialectId: operation.providerDialectId }, reference));
  }

  /**
   * Binds a request's provider file references to the one account that can
   * read them, before any route is built. A file ID names no account, and
   * another account would read a different file or none, so across every
   * member the request may reach (each candidate and its fallback Groups,
   * ready or not, as for client-held provider state) the members whose wire
   * carries every reference must share one account. None refuses the route;
   * several refuse the reference as ambiguous. `#capableMembers` then admits
   * only that account's members, so no retry, ranking, fallback or other
   * candidate can send a reference anywhere else. A continuation pinned to a
   * candidate or deployment that cannot read the references conflicts.
   */
  #bindFileReferences(
    roots: readonly CompiledPublicGroup[],
    request: CanonicalResponseRequest,
    context: CredentialContext,
    pin: { readonly candidate?: CompiledPublicGroup; readonly deploymentId?: string } = {},
    modelGroup?: CompiledModelGroup,
  ): void {
    const references = requestedFileReferences(request);
    if (references.length === 0) return;
    const accounts = new Set<string>();
    const carriers = new Set<string>();
    for (const root of roots) {
      const candidateContext = modelGroup === undefined ? context : modelGroupProviderContext(modelGroup, root, context);
      for (const group of this.#reachableGroups(root)) for (const member of this.#approval(group).members) {
        if (!providerAllowed(candidateContext.providerConfinement, member.binding.deployment.providerId)) continue;
        if (!this.#carriesFileReferences(group, member, references)) continue;
        for (const account of this.#keyedIdentities(candidateContext, group.tenantId, member.binding.deployment, fileReferenceAccount)) accounts.add(account);
        carriers.add(member.deploymentId);
      }
    }
    if (accounts.size === 0) throw fileReferenceRefusal('router.file_reference.incompatible_route', references, 'No route of this model reaches a provider and account that can read this provider file reference.');
    if (accounts.size > 1) throw fileReferenceRefusal('router.file_reference.ambiguous_owner', references, 'This model is served through more than one account that could hold this provider file reference.');
    const pinnedCandidateCarries = pin.candidate === undefined || this.#reachableGroups(pin.candidate).some((group) => (
      this.#approval(group).members.some((member) => carriers.has(member.deploymentId))
    ));
    if (!pinnedCandidateCarries || (pin.deploymentId !== undefined && !carriers.has(pin.deploymentId))) {
      throw fileReferenceRefusal('router.file_reference.affinity_conflict', references, 'The continuation is pinned to a target that cannot read this provider file reference.');
    }
  }

  /**
   * Distinct credentials for unleased tool-result admission. A route requiring
   * an owned lease may have served with a retired key even when one remains.
   */
  #reachableCredentials(roots: readonly CompiledPublicGroup[], context: CredentialContext, modelGroup?: CompiledModelGroup) {
    let requiresLease = false;
    const identities = new Set(roots.flatMap((candidate) => {
      const candidateContext = modelGroup === undefined ? context : modelGroupProviderContext(modelGroup, candidate, context);
      return this.#reachableGroups(candidate).flatMap((group) => this.#approval(group).members
        .flatMap(({ binding: { deployment } }) => {
          const keys = this.#keyedIdentities(candidateContext, group.tenantId, deployment, credentialKey);
          if (keys.length > 0 && this.#credentialAffinity(group.tenantId, deployment) === 'require-lease') requiresLease = true;
          return keys;
        }));
    }));
    return { requiresLease, count: identities.size };
  }

  /**
   * Tool-result affinity before ranking: every trailing tool result needs an owned
   * lease in this ModelGroup's namespace, the leases name one target, and that
   * target pins the candidate that served it.
   */
  async #modelGroupLeasePin(
    handle: CompiledPublicModelGroup,
    approved: ApprovedModelGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
  ): Promise<CompiledPublicGroup | undefined> {
    const references = [...continuationLookupReferences(request), ...(context.lookupReferences ?? [])];
    if (references.length === 0) return undefined;
    const reachable = this.#reachableCredentials(approved.candidates, context, approved.modelGroup);
    const unleasedEligible = !reachable.requiresLease && context.requiredServingReceipt === undefined
      && unleasedToolResultsAdmissible(request, references, [], reachable.count, supportsCompiledToolCustody(handle));
    const leases = await routerContinuationStore(this.#ports.continuationStore, handle).resolve(continuationLookup(context.ownerKey, modelGroupNamespace(handle), references));
    const leaseFor = (reference: ContinuationLookupReference) => leases.find((lease) => (
      lease.keys.some((key) => continuationKeyId(key) === continuationKeyId(reference.key))
    ));
    if (unleasedEligible && leases.length === 0) return undefined;
    const missing = references.find((reference) => leaseFor(reference) === undefined);
    if (missing !== undefined) {
      const issue = { code: 'router.continuation.affinity_missing', path: missing.path, feature: 'provider continuation affinity', fidelity: 'unsupported' as const, reason: 'No owned continuation lease in this ModelGroup resolves this item.' };
      if (missing.key.type === 'tool_call') throw new CompiledFidelityRefusal([issue], 'continuation-state-unavailable');
      throw new FidelityError([issue], 'request');
    }
    const resolved = references.map((reference) => ({ reference, target: leaseFor(reference)!.nativeWitness?.dispatchTarget ?? leaseFor(reference)!.target }));
    const [first, ...rest] = resolved;
    const conflicting = rest.filter(({ target }) => !sameLeaseTarget(target, first!.target));
    if (conflicting.length > 0) {
      throw affinityRefusal(
        'router.continuation.affinity_conflict', conflicting[0]!.reference.path, 'The continuation leases name different targets.',
        [first!.reference.path, ...conflicting.slice(1).map(({ reference }) => reference.path)],
      );
    }
    const candidate = approved.candidates.find((entry) => this.#reachableGroups(entry).some((group) => (
      group.deploymentIds.includes(first!.target.originDeploymentId)
    )));
    if (candidate === undefined) {
      throw affinityRefusal('router.continuation.affinity_unavailable', first!.reference.path, 'The leased target is no longer a candidate of this ModelGroup.');
    }
    return candidate;
  }

  /** The candidate a restored public tool custody record names, before it is restored. */
  async #modelGroupCustodyPin(
    handle: CompiledPublicModelGroup,
    approved: ApprovedModelGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
  ): Promise<CompiledPublicGroup | undefined> {
    const storage = context.publicToolReplayStorage;
    if (storage === undefined || !hasPublicToolReplayHandles(request.input)) return undefined;
    const authority = await publicToolReplayRecordAuthority(context.ownerKey, request.input, storage.store, this.#ports.now ?? storage.now);
    if (authority === undefined) return undefined;
    const candidate = approved.candidates.find((entry) => entry.group.groupId === authority.groupId);
    if (candidate === undefined || authority.modelGroupId !== handle.modelGroupId || !supportsCompiledToolCustody(candidate)) {
      throw new ResponseContinuationKeyError('Public tool replay handle is outside the requested authority.');
    }
    return candidate;
  }

  #rankedModelGroupCandidates(approved: ApprovedModelGroup): readonly CompiledPublicGroup[] {
    return approved.selection.ranked.flatMap((member) => approved.candidates.filter((candidate) => candidate.group.canonicalModelId === member.modelId));
  }

  /**
   * The effort-aware candidates that, at best effort, drop a manual thinking
   * budget sent without an effort: the same public preparation planning runs
   * removes it through the Group's reviewed drop and discloses it. A
   * candidate that takes the budget, or refuses it, is not among them.
   */
  #budgetDroppingCandidates(approved: ApprovedModelGroup, request: CanonicalResponseRequest): ReadonlySet<string> {
    const dropped = new Set<string>();
    if (approved.efforts === undefined || request.reasoning?.effort != null || request.reasoning?.budgetTokens == null) return dropped;
    for (const candidate of approved.candidates) {
      const admission = candidateAdmission(candidate, request);
      if (admission.policy !== 'best_effort') continue;
      try {
        const prepared = this.#preparedRequest(candidate, admission.request);
        if (prepared.reasoning?.budgetTokens == null) dropped.add(candidate.group.canonicalModelId);
      } catch (error) {
        if (!admissionRefusal(error)) throw error;
      }
    }
    return dropped;
  }

  /**
   * At best effort, when no candidate ranked in a stated effort's slot can
   * serve it, the effort-aware candidates whose public preparation drops that
   * effort through the Group's reviewed drop; undefined when one can, or the
   * request is strict. A ranked candidate serves the slot when it prepares at
   * its own fidelity policy, keeping the effort or dropping it; only a refusal
   * of the effort itself leaves it unable to. A strict-only candidate, or one
   * that replays the native request, is never among those returned.
   */
  #effortDroppingCandidates(approved: ApprovedModelGroup, request: CanonicalResponseRequest): ReadonlySet<string> | undefined {
    const requested = request.reasoning?.effort;
    if (approved.efforts === undefined || requested == null || requested === 'none' || request.fidelity === 'strict') return undefined;
    const ranked = new Set(statedEffortSlot(approved.efforts, requested).ranking.selection.ranked.map((member) => member.modelId));
    const dropped = new Set<string>();
    for (const candidate of approved.candidates) {
      const modelId = candidate.group.canonicalModelId;
      const { policy, request: candidateRequest } = candidateAdmission(candidate, request);
      if (policy === undefined) {
        if (ranked.has(modelId)) return undefined;
        continue;
      }
      try {
        const prepared = this.#preparedRequest(candidate, candidateRequest);
        if (ranked.has(modelId)) return undefined;
        if (policy === 'best_effort' && prepared.reasoning?.effort == null && nativeRequestPreservationCapability(prepared) === undefined) dropped.add(modelId);
      } catch (error) {
        if (!admissionRefusal(error)) throw error;
        if (ranked.has(modelId) && !effortSlotAdmissionRefusal(error)) return undefined;
      }
    }
    return dropped;
  }

  /** Receipt members in strategy order; ties fall back to authored order. */
  #rankedReceiptCandidates(approved: ApprovedModelGroup, request: CanonicalResponseRequest, admitted: ModelGroupPlan['admitted'], context: CompiledExecutionContext, ranking: RequestRanking): readonly CompiledPublicGroup[] {
    // Receipt population only: these exact bindings already admitted their
    // effective named-target requests. They need not admit the primary's
    // unoverridden controls, and must never become engine dispatch candidates.
    const targets = new Set(admitted.flatMap((entry) => entry.namedFallbackPlan?.kind === 'named'
      ? entry.namedFallbackPlan.members.flatMap((member) => member.targets) : []));
    const requests = new Map<CompiledPublicGroup, CanonicalResponseRequest>();
    for (const candidate of approved.candidates) {
      try {
        const admission = candidateAdmission(candidate, request);
        if (admission.policy !== undefined) requests.set(candidate, withRankedEffort(this.#preparedRequest(candidate, admission.request), ranking, candidate.group.canonicalModelId));
      } catch (error) {
        if (!admissionRefusal(error)) throw error;
      }
    }
    const members = new Map(approved.candidates.map((candidate) => [candidate, [...new Set([
      ...(requests.has(candidate) ? this.#capableMembers(candidate, requests.get(candidate)!).map((member) => member.binding) : []),
      ...this.#approval(candidate).members.filter((member) => targets.has(member.binding)).map((member) => member.binding),
    ])].filter((binding) => this.#dispatchable(modelGroupProviderContext(approved.modelGroup, candidate, context), candidate.tenantId, binding.deployment))]));
    const ready = approved.candidates.filter((candidate) => members.get(candidate)!.length > 0);
    const byModel = new Map(ready.map((candidate) => [candidate.group.canonicalModelId, candidate]));
    return approved.selection.ranked.flatMap((member) => byModel.has(member.modelId) ? [byModel.get(member.modelId)!] : []);
  }

  /**
   * Pins, ranks and admits once, before any credential or route. A caller's
   * named policy applies to every candidate; a request that names none admits
   * each candidate under that candidate Group's own default, as a direct
   * request to it would be (candidateAdmission).
   */
  async #modelGroupPlan(
    handle: CompiledPublicModelGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    custody: boolean,
  ): Promise<ModelGroupPlan> {
    try {
      return await this.#rankedModelGroupPlan(handle, request, context, custody);
    } catch (error) {
      if (!unreadyWalkRefusal(error) && (!(error instanceof CompiledGroupError) || (error.kind !== 'NotFound' && !effortSlotAdmissionRefusal(error) && !searchRefusal(error)))) throw error;
      const configured = this.#admittedModelGroup(handle, context);
      const approved = scopedRanking(configured, (group) => this.#eligibleMembers(group, modelGroupProviderContext(configured.modelGroup, group, context)));
      const ranking = this.#onlyReadyOffRanking(approved, approved.candidates, request, context);
      if (ranking === undefined) throw error;
      return this.#rankedModelGroupPlan(handle, request, context, custody, ranking);
    }
  }

  #onlyReadyOffRanking(approved: ApprovedModelGroup, candidates: readonly CompiledPublicGroup[], request: CanonicalResponseRequest, context: CompiledExecutionContext): RequestRanking | undefined {
    const efforts = approved.efforts;
    if (!efforts?.disabledOnly.length || hasReasoningControl(request) || request.reasoning?.summary != null) return undefined;
    // The scored model and the deployment that accepts none must both be in this call's scope.
    let canDisable = false;
    for (const candidate of candidates) {
      const modelId = candidate.group.canonicalModelId;
      if (!efforts.scored.includes(modelId)) continue;
      const members = this.#eligibleMembers(candidate, modelGroupProviderContext(approved.modelGroup, candidate, context));
      if (!members.length) continue;
      if (!efforts.disabledOnly.includes(modelId) || (sameProtocolTarget(candidate, singleWireOperation(candidate.group)) && nativeRequestPreservationCapability(request) !== undefined)) return undefined;
      if (groupClientProfile(candidate, members).reasoningEfforts.includes('none')) canDisable = true;
    }
    if (!canDisable) return undefined;
    const selection = efforts.disabled.selection;
    return { selection, sends: new Map(selection.ranked.map(({ modelId }) => [modelId, 'none'])) };
  }

  async #rankedModelGroupPlan(
    handle: CompiledPublicModelGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    custody: boolean,
    onlyOff?: RequestRanking,
  ): Promise<ModelGroupPlan> {
    const configured = this.#admittedModelGroup(handle, context);
    this.#assertSearchOrigin(configured.candidates, request, context, configured.modelGroup);
    const admittedGroup = scopedRanking(configured, (group) => this.#eligibleMembers(group, modelGroupProviderContext(configured.modelGroup, group, context)));
    // Pins read only the admitted candidates, so they resolve before the ranking can refuse.
    const custodyPin = custody ? await this.#modelGroupCustodyPin(handle, admittedGroup, request, context) : undefined;
    const receiptTarget = context.requiredServingReceipt === undefined ? undefined : this.#validateModelGroupReceipt(handle, context.requiredServingReceipt);
    const receiptPin = receiptTarget?.candidate;
    const leasePin = custodyPin === undefined ? await this.#modelGroupLeasePin(handle, admittedGroup, request, context) : undefined;
    if (receiptPin !== undefined && leasePin !== undefined && receiptPin !== leasePin) {
      throw affinityRefusal('router.continuation.affinity_conflict', '$', 'The continuation receipt and its leases name different candidates.');
    }
    const pin = custodyPin ?? receiptPin ?? leasePin;
    // A retry may select reasoning off because a different member qualifies.
    // A continuation can use that setting only when its own pin qualifies.
    const offRanking = pin === undefined ? onlyOff : this.#onlyReadyOffRanking(admittedGroup, [pin], request, context);
    const ranking = offRanking ?? requestRanking(handle, admittedGroup, request, pin?.group.canonicalModelId, this.#budgetDroppingCandidates(admittedGroup, request),
      this.#effortDroppingCandidates(admittedGroup, request));
    // Every later step reads the ranking this request uses.
    const approved: ApprovedModelGroup = ranking.selection === admittedGroup.selection ? admittedGroup : { ...admittedGroup, selection: ranking.selection };
    const receipt = context.requiredServingReceipt;
    const pinnedDeploymentId = receipt?.kind === 'provider-managed' ? receipt.dispatch.deploymentId : receipt?.serving.deploymentId;
    const capableMembers = (candidate: CompiledPublicGroup, prepared: CanonicalResponseRequest, admission?: CredentialContext) =>
      this.#capableMembers(receiptTarget?.serving ?? candidate, prepared, pinnedDeploymentId, admission);
    const searchRefusals: { candidate: CompiledPublicGroup; context: CredentialContext; error: CompiledGroupError }[] = [];
    const requested = request.fidelity ?? 'strict';
    const outcomes: CompiledModelGroupAdmission[] = [];
    const admitted: ModelGroupPlan['admitted'][number][] = [];
    const refusals = new AuthoredFirstRefusal(approved.candidates);
    const candidateRefusals = new Map<CompiledPublicGroup, unknown>();
    // Candidates that would admit the turn but cannot store it; the caller
    // could still have them serve it unstored.
    let tooLargeToStore = false;
    // Every ranked member refused only for the slot's effort: the slot cannot be served.
    let refusedForEffortSlot = true;
    // Otherwise the caller hears a member's own refusal, not a slot's effort refusal.
    const otherRefusals = new AuthoredFirstRefusal(approved.candidates);
    const keys = new Map<CompiledPublicGroup, StrategyTreeSelectionKeys>();
    for (const member of approved.selection.explanation.members) {
      if (member.outcome === 'ranked') {
        const candidate = approved.candidates.find((candidate) => candidate.group.canonicalModelId === member.model);
        if (candidate !== undefined) keys.set(candidate, member.metrics);
      }
    }
    const perDialect = operatorRoute(approved.modelGroup);
    const candidates = this.#rankedModelGroupCandidates(approved);
    const ordered = pin !== undefined ? [pin] : perDialect
      ? orderByProviders(candidates, context.providerOrder, (candidate) => this.#approval(candidate).members[0]?.binding.deployment.providerId ?? '')
      : candidates;
    // A foreign member every provider authority of this call leaves out is skipped with that reason.
    let foreignExcluded = false;
    for (const candidate of ordered) {
      const candidateContext = modelGroupProviderContext(approved.modelGroup, candidate, context);
      if (this.#owners.has(candidate) && this.#approval(candidate).members.every(({ binding: { deployment } }) => (
        excludesProvider(candidateContext, deployment) || !providerAllowed(candidateContext.providerConfinement, deployment.providerId)
      ))) {
        foreignExcluded = true;
        outcomes.push({ modelId: candidate.group.canonicalModelId, groupId: candidate.group.groupId, admitted: false,
          code: 'provider_excluded', reason: `Group ${candidate.group.groupId} serves through a provider this request excludes` });
        continue;
      }
      const { policy, request: candidateRequest } = candidateAdmission(candidate, request);
      try {
        if (policy === undefined) throw unsupportedRequestError(`Group ${candidate.group.groupId} rejects fidelity policy ${requested}`);
        const prepared = withRankedEffort(this.#preparedRequest(candidate, candidateRequest), ranking, candidate.group.canonicalModelId);
        if (capableMembers(candidate, prepared, candidateContext).length === 0) throw unsupportedRequestError(`Group ${candidate.group.groupId} has no member admitting the complete request`);
        const namedFallbackPlan = this.#own(candidate).#namedFallbackAdmission(candidate, prepared, candidateContext, approved);
        if (storedTurnTooLarge(candidate, context)) {
          tooLargeToStore = true;
          outcomes.push({
            modelId: candidate.group.canonicalModelId, groupId: candidate.group.groupId, admitted: false,
            code: 'canonical_history_too_large', reason: `Group ${candidate.group.groupId} keeps canonical history, which cannot hold this stored turn`,
          });
          continue;
        }
        admitted.push({ context: candidateContext, candidate, request: candidateRequest, prepared, ...(namedFallbackPlan === undefined ? {} : { namedFallbackPlan }) });
        outcomes.push({ modelId: candidate.group.canonicalModelId, groupId: candidate.group.groupId, admitted: true });
      } catch (error) {
        if (!admissionRefusal(error)) throw error;
        refusals.note(candidate, error);
        candidateRefusals.set(candidate, error);
        if (searchRefusal(error)) searchRefusals.push({ candidate, context: candidateContext, error });
        if (!effortSlotAdmissionRefusal(error)) {
          refusedForEffortSlot = false;
          otherRefusals.note(candidate, error);
        }
        outcomes.push({
          modelId: candidate.group.canonicalModelId, groupId: candidate.group.groupId, admitted: false,
          code: admissionRefusalCode(error), reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // Before ranking, once each candidate has owed its own input refusals:
    // file references bind across every candidate, so neither ranking nor a
    // move to the next candidate can reach another account. A pinned
    // candidate that cannot read them conflicts, even when it refused.
    if (admitted.length > 0 || pin !== undefined) {
      this.#bindFileReferences(approved.candidates, request, context, {
        ...(pin === undefined ? {} : { candidate: pin }),
        ...(pinnedDeploymentId === undefined ? {} : { deploymentId: pinnedDeploymentId }),
      }, approved.modelGroup);
    }
    context.onModelGroupAdmission?.(Object.freeze(outcomes));
    // Sending store: false would let a refused canonical-history candidate
    // serve, so that refusal is the one the caller can act on.
    if (admitted.length === 0) {
      if (tooLargeToStore) throw new ResponseContinuationInputTooLargeError();
      if (foreignExcluded && refusals.refused === undefined) throw new CompiledProviderExcludedError({ foreignMember: true });
      if (pin === undefined && admittedGroup.efforts !== undefined && ordered.length > 0) {
        if (refusedForEffortSlot) throw effortSlotRefusal(handle, admittedGroup.efforts, request);
        throw addressedRefusal(otherRefusals.refused?.error, handle.publicModelId);
      }
      throw addressedRefusal(refusals.refused?.error, handle.publicModelId);
    }
    // A candidate this caller's exclusion leaves no member of drops out here,
    // as an unready one does, so the walk routes around it.
    const ready = admitted.filter((entry) => capableMembers(entry.candidate, entry.prepared).some((member) => this.#dispatchable(entry.context, entry.candidate.tenantId, member.binding.deployment)));
    if (ready.length === 0) {
      if (tooLargeToStore) throw new ResponseContinuationInputTooLargeError();
      // A ranked, enabled Group refused search. An unavailable Group
      // elsewhere in the catalogue must not turn that refusal into a 404.
      const unsupported = searchRefusals.find((entry) => this.#eligibleMembers(entry.candidate, entry.context).length > 0);
      if (unsupported !== undefined) throw unsupported.error;
      // The candidates this call can dispatch to refused the request, so
      // the first of them, in authored order as for any refusal, answers for
      // it, not the missing keys of the candidates that admit it.
      const readyRefusal = () => {
        if (pin !== undefined) return undefined;
        for (const candidate of approved.candidates) {
          const entry = admitted.find((admittedEntry) => admittedEntry.candidate === candidate);
          const refusal = entry !== undefined
            ? this.#readyMemberRefusal(candidate, entry.prepared, entry.context)
            : this.#eligibleMembers(candidate, modelGroupProviderContext(approved.modelGroup, candidate, context)).length > 0 ? candidateRefusals.get(candidate) : undefined;
          if (refusal !== undefined) return markUnreadyWalkRefusal(addressedRefusal(refusal, handle.publicModelId));
        }
        return undefined;
      };
      // A pin refusal recommends only a member this call could dispatch to without its pin.
      const servable = new Set(admitted.flatMap((entry) => {
        const authority = withoutRequestPin(entry.context);
        return capableMembers(entry.candidate, entry.prepared)
          .filter((member) => this.#dispatchable(authority, entry.candidate.tenantId, member.binding.deployment))
          .map((member) => member.deploymentId);
      }));
      const alternatives: PinAlternatives = { servable: (deployment) => servable.has(deployment.deploymentId), refusal: readyRefusal };
      assertProviderConfinement(context, admitted.flatMap((entry) => capableMembers(entry.candidate, entry.prepared).map((member) => member.binding.deployment)), request, alternatives);
      for (const entry of admitted) {
        assertProviderConfinement(entry.context, capableMembers(entry.candidate, entry.prepared).map((member) => member.binding.deployment), request, alternatives);
      }
      // Ahead of the lease refusal, so a turn pinned by lease, receipt or both
      // to an excluded provider is refused as the caller's exclusion.
      if (admitted.some((entry) => capableMembers(entry.candidate, entry.prepared).some((member) => excludesProvider(context, member.binding.deployment)))) {
        throw new CompiledProviderExcludedError();
      }
      if (leasePin !== undefined) throw affinityRefusal('router.continuation.affinity_unavailable', '$', 'The leased target is no longer a ready candidate of this ModelGroup.');
      const refused = readyRefusal();
      if (refused !== undefined) throw refused;
      throw new CompiledModelUnavailableError(`ModelGroup ${handle.modelGroupId} has no credential-ready candidate with valid endpoint configuration`);
    }
    const byModel = new Map(ready.map((entry) => [entry.candidate.group.canonicalModelId, entry]));
    const ranked = ordered.flatMap((candidate) => {
      const entry = byModel.get(candidate.group.canonicalModelId);
      return entry === undefined ? [] : [entry];
    });
    // A named native fallback may serve another member even when continuation
    // pins dispatch. Capture that member's ranking facts before the provider call.
    const rankedOrder = admitted.some((entry) => entry.namedFallbackPlan?.kind === 'named')
      ? this.#rankedReceiptCandidates(approved, request, admitted, context, ranking)
      : [...ranked.map((entry) => entry.candidate), ...ordered.filter((candidate) => !ranked.some((entry) => entry.candidate === candidate))];
    // A pinned member the request's ranking leaves out still has a position: it serves the turn.
    const receiptOrder = pin === undefined || rankedOrder.includes(pin) ? rankedOrder : [...rankedOrder, pin];
    // Receipt positions describe the authored strategy population, including
    // semantic refusals, rather than renumbering an admitted subset.
    const positions = new Map((pin === undefined ? ordered : receiptOrder).map((candidate, index) => [candidate, index + 1]));
    const selection: ModelGroupSelectionState = {
      strategy: { source: approved.modelGroup.strategySource, id: approved.modelGroup.modelGroupStrategy.modelGroupStrategyId, digest: approved.modelGroup.modelGroupStrategy.strategyDigest },
      positions, keys, attempts: [],
    };
    return {
      approved,
      budget: { maximum: Math.min(approved.modelGroup.maxRequestNativeAttempts, approved.dialect.totalNativeAttemptCeiling), used: 0 },
      pinned: pin !== undefined,
      selection,
      admitted: Object.freeze(ranked),
    };
  }

  #selectionReceipt(scope: ModelGroupScope | undefined, servedModel?: string): CompiledServingSelection | undefined {
    const selected = scope?.selection;
    if (selected === undefined) return undefined;
    const candidate = servedModel === undefined ? selected.candidate
      : [...selected.state.positions.keys()].find((entry) => entry.group.canonicalModelId === servedModel);
    if (candidate === undefined) return {
      strategy: selected.state.strategy, fallbackTarget: { model: servedModel! },
      attempts: [...selected.state.attempts, { model: servedModel!, result: 'served' }],
    };
    return {
      strategy: selected.state.strategy,
      position: selected.state.positions.get(candidate)!,
      keys: selected.state.keys.get(candidate) ?? {},
      attempts: [...selected.state.attempts, { model: servedModel ?? selected.candidate.group.canonicalModelId, result: 'served' }],
    };
  }

  /** A member's failure ends the walk, reporting the earlier ones, or is recorded so the walk moves on. */
  #modelGroupMemberFailed(plan: ModelGroupPlan, scope: ModelGroupScope, candidate: CompiledPublicGroup, failures: WalkFailures, error: unknown): void {
    if (!this.#movesOn(plan, scope, error)) throw failures.ending(error);
    const failure = modelGroupFailure(error, scope.lastDeployment);
    if (scope.lastDeployment !== undefined && failure !== undefined) plan.selection.attempts.push({ model: candidate.group.canonicalModelId, result: `failed:${failure}` });
    failures.record(scope, candidate, error);
  }

  /** Whether a candidate's failure lets the walk move to the next model. */
  #movesOn(plan: ModelGroupPlan, scope: ModelGroupScope, error: unknown): boolean {
    if (plan.pinned || scope.committed || budgetExhausted(plan.budget)) return false;
    // Once the request has sent an attempt, a candidate refused because the request's keys are cooling is passed,
    // whatever classes lead on: its refusal never stands in for a failure a provider gave.
    if (plan.budget.used > 0 && isKeyCoolingRefusal(error)) return true;
    // A candidate refused before its first native attempt could not serve the
    // request exactly, as if admission had refused it; it cost nothing. So
    // could a custody candidate whose record cannot hold the tool turn.
    if (scope.lastDeployment === undefined && (preDispatchRefusal(error) || error instanceof PublicToolTurnTooLargeError)) return true;
    const failure = modelGroupFailure(error, scope.lastDeployment);
    return failure !== undefined && plan.approved.modelGroup.fallbackEligibleFailureClasses.includes(failure);
  }

  #modelGroupScope(
    handle: CompiledPublicModelGroup,
    plan: ModelGroupPlan,
    entry: ModelGroupPlan['admitted'][number],
    context: CompiledExecutionContext,
  ): ModelGroupScope {
    return { handle, router: this, credentialContext: context, selection: { state: plan.selection, candidate: entry.candidate }, budget: plan.budget, preparedRequest: entry.prepared,
      ...(entry.namedFallbackPlan === undefined ? {} : { namedFallbackPlan: entry.namedFallbackPlan }), committed: false };
  }

  async #walkModelGroup<Result>(
    handle: CompiledPublicModelGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    custody: boolean,
    execute: (candidate: CompiledPublicGroup, request: CanonicalResponseRequest, scope: ModelGroupScope, context: CompiledExecutionContext) => Promise<Result>,
  ): Promise<Result> {
    const plan = await this.#modelGroupPlan(handle, request, context, custody);
    const failures = new WalkFailures(handle, plan.approved.candidates, this.#ports.now ?? Date.now);
    for (const entry of plan.admitted) {
      const scope = this.#modelGroupScope(handle, plan, entry, context);
      try {
        return await execute(entry.candidate, entry.request, scope, entry.context);
      } catch (error) {
        this.#modelGroupMemberFailed(plan, scope, entry.candidate, failures, error);
      }
    }
    throw failures.surfaced();
  }

  async *#streamModelGroup(
    handle: CompiledPublicModelGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
  ): AsyncGenerator<CompiledProjectedStreamEvent, void, void> {
    if (request.stream === false) throw requestError('stream execution cannot admit stream: false');
    const plan = await this.#modelGroupPlan(handle, carryRequestAdmission(request, { ...request, stream: true }), context, true);
    const failures = new WalkFailures(handle, plan.approved.candidates, this.#ports.now ?? Date.now);
    for (const entry of plan.admitted) {
      const scope = this.#modelGroupScope(handle, plan, entry, context);
      try {
        yield* this.#own(entry.candidate).#streamProjectedGroup(entry.candidate, entry.request, entry.context, scope);
        return;
      } catch (error) {
        this.#modelGroupMemberFailed(plan, scope, entry.candidate, failures, error);
      }
    }
    throw failures.surfaced();
  }

  #callOptions(
    root: CompiledPublicGroup,
    retryGroup: CompiledPublicGroup,
    requestBudget: RequestAttemptBudget,
    groupBudget: RequestAttemptBudget,
    context: CompiledExecutionContext,
    request: CanonicalResponseRequest,
    scope?: ModelGroupScope,
    namedSession?: NamedFallbackObservationSession,
    unleasedToolCalls = false,
    onUnleasedToolCallsServed?: () => void,
    custody?: CompiledToolCustodyTransaction,
    assertUnleasedRequest?: () => void,
    partialToolCallHit = false,
    followUp?: 'create' | 'stream',
  ) {
    const ownedLossPoint = compiledToolCustodyLossPoint(custody);
    // A provider-managed fallback chain is not retried in place.
    const ownedCredentialAffinity = this.#approval(retryGroup).members.some((member) => this.#tracksCredentialAffinity(retryGroup.tenantId, member.binding.deployment));
    const followUpRetry = followUp === undefined || namedSession !== undefined || ownedCredentialAffinity ? undefined : retryGroup.group.routingStrategy.followUpRetry;
    const inputFacts = (value: CanonicalResponseRequest) => canonicalStringify({ input: value.input, ...(value.instructions === undefined ? {} : { instructions: value.instructions }) });
    const preparedInput = ownedLossPoint ? inputFacts(request) : undefined;
    let candidateRequest: CanonicalResponseRequest | undefined;
    let candidateMember: CompiledGroupMember | undefined;
    const assertCandidateInput = () => {
      assertUnleasedRequest?.();
      if (ownedLossPoint && candidateRequest !== undefined && inputFacts(candidateRequest) !== preparedInput) throw new CompiledGroupError('owned loss-point input materialized recorded state', { kind: 'UnsupportedRequest', publicReason: 'continuation-state-unavailable' });
    };
    // A router's leases live by its own ports, whichever configuration serves the candidate.
    const leasePorts = (scope?.router ?? this).#ports;
    const continuationStore = routerContinuationStore(leasePorts.continuationStore, scope?.handle);
    const namespace = scope === undefined ? continuationNamespace(root, singleWireOperation(root.group)) : modelGroupNamespace(scope.handle);
    const credentials = (context as CredentialContext)[REQUEST_CREDENTIALS];
    const putLease = (lease: ProviderContinuationLease) => {
      const credentialAffinity = credentials?.signed.get(lease.target.originDeploymentId)?.credentialAffinity;
      return continuationStore.put(credentialAffinity === undefined ? lease : { ...lease, credentialAffinity });
    };
    const ownedStore: ContinuationLeaseStore = {
      put: putLease,
      consume: (lookup) => continuationStore.consume(lookup),
      resolve: async (lookup) => {
        if (lookup.ownerKey !== context.ownerKey || lookup.publicModelGroup !== namespace) throw new CompiledGroupError('owned loss-point lookup scope changed', { kind: 'UnsupportedRequest', publicReason: 'continuation-state-unavailable' });
        const leases = await continuationStore.resolve(lookup);
        if (leases.length !== 0) throw new CompiledGroupError('owned loss-point public references require an empty lookup', { kind: 'UnsupportedRequest', publicReason: 'continuation-state-unavailable' });
        context.signal?.throwIfAborted();
        assertCandidateInput();
        return Object.freeze([]);
      },
    };
    // Core looks leases up again after admission; one that appears only then is held to the same rule.
    const activeReferences = new Set([...continuationLookupReferences(request), ...(context.lookupReferences ?? [])].map(({ key }) => continuationKeyId(key)));
    const leasedKeyStore: ContinuationLeaseStore = this.#ports.authentication.candidates === undefined && !ownedCredentialAffinity ? continuationStore : {
      put: putLease,
      consume: (lookup) => continuationStore.consume(lookup),
      resolve: async (lookup) => {
        const leases = await continuationStore.resolve(lookup);
        if (lookup.keys.some((key) => activeReferences.has(continuationKeyId(key)))) {
          const observed = await this.#continuationCredentialPin(root, leases, context, context.requiredServingReceipt);
          if (!sameCredentialPin(credentials?.continuation, observed)) {
            throw affinityRefusal('router.continuation.affinity_conflict', '$', 'Continuation routing changed during admission.');
          }
        } else if (ownedCredentialAffinity) {
          // Restoring an optional, earlier provider signature can never widen the active turn's pin.
          return leases.filter((lease) => sameCredentialPin(credentials?.continuation, leaseCredentialPin(lease)));
        } else {
          await this.#continuationCredentialPin(retryGroup, leases, context);
        }
        return leases;
      },
    };
    const observers = [
      ...(this.#ports.observer === undefined ? [] : [this.#ports.observer]),
      ...(context.observer === undefined ? [] : [context.observer]),
    ];
    const replayRetentionMs = singleWireOperation(retryGroup.group).replayRetentionMs;
    const spansContinuationDomains = membersSpanContinuationDomains(retryGroup, this.#approval(retryGroup).members);
    const secrets = context.secrets ?? this.#ports.secrets;
    const storageCeilingMs = Math.min(
      leasePorts.continuationStorageTtlMs ?? Number.POSITIVE_INFINITY,
      context.publicToolReplayStorage?.ttlMs ?? Number.POSITIVE_INFINITY,
    );
    return {
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      // No native call starts past the call's deadline, though its timer may not have fired yet.
      ...(context.remainingMs === undefined ? {} : { remainingMs: context.remainingMs }),
      ...(secrets === undefined ? {} : { secrets }),
      ...(observers.length === 0 ? {} : { observers }),
      ...(context.requestIdOverride === undefined ? {} : { requestIdOverride: context.requestIdOverride }),
      ...(this.#ports.keepRaw === true && context.captureRaw !== undefined ? { captureRaw: context.captureRaw } : {}),
      ...(context.observeUsage === undefined ? {} : { observeUsage: context.observeUsage }),
      ...(this.#ports.keepRaw === true && context.captureRawEvent !== undefined ? {
        captureRawEvent: context.captureRawEvent,
        rawEventBudgetBytes: MAX_BUFFERED_STREAM_BYTES,
        ...(context.onRawEventsTruncated === undefined ? {} : { onRawEventsTruncated: context.onRawEventsTruncated }),
      } : {}),
      // A Messages caller already says where to cache; add nothing of our own.
      ...(root.group.clientDialectId === 'anthropic.messages' ? { promptCachePlacement: 'caller' as const } : {}),
      promptCacheScope: context.ownerKey,
      prepareCandidateRequest: (input: CanonicalResponseRequest, route: { readonly deploymentId?: string }) => {
        candidateRequest = input;
        assertCandidateInput();
        const member = this.#approval(retryGroup).members.find((entry) => entry.deploymentId === route.deploymentId);
        if (member === undefined) throw new CompiledGroupError('candidate route has no admitted member');
        candidateMember = member;
        try {
          carryRequestAdmission(request, input);
          candidateRequest = this.#prepareMemberRequest(retryGroup, member, input);
          return candidateRequest;
        } catch (error) {
          if (!admissionRefusal(error)) throw error;
          // The analyzer reports unsupported and lets Core continue its walk.
          return input;
        }
      },
      ...(context.onServingReceipt === undefined || namedSession !== undefined ? {} : {
        onDeploymentSelected: (selection: { readonly deploymentId: string }) => {
          const signed = credentials?.signed.get(selection.deploymentId);
          const receipt = this.#servingReceipt(root, retryGroup, selection.deploymentId, scope?.handle, this.#selectionReceipt(scope));
          context.onServingReceipt?.(deepFreeze({
            ...receipt,
            ...(signed === undefined ? {} : { providerKey: signed.key }),
            ...(signed?.credentialAffinity === undefined ? {} : { serving: { ...receipt.serving, credentialAffinity: signed.credentialAffinity } }),
          }));
        },
      }),
      ...(namedSession === undefined ? { continuation: {
        store: ownedLossPoint ? ownedStore : leasedKeyStore,
        unleasedToolCalls: unleasedToolCalls || ownedLossPoint ? 'unpinned' as const : 'refuse' as const,
        ...(unleasedToolCalls && onUnleasedToolCallsServed !== undefined ? { onUnleasedToolCallsServed } : {}),
        ...(partialToolCallHit ? { toolCallLossPoint: true as const } : {}),
        ownerKey: context.ownerKey,
        publicModelGroup: namespace,
        ...(context.lookupReferences === undefined ? {} : { lookupReferences: context.lookupReferences }),
        ...(replayRetentionMs === undefined
          ? (leasePorts.leaseTtlMs === undefined ? {} : { leaseTtlMs: leasePorts.leaseTtlMs })
          : { leaseTtlMs: Math.min(replayRetentionMs, storageCeilingMs) }),
        ...(leasePorts.now === undefined ? {} : { now: leasePorts.now }),
        ...(leasePorts.randomUuid === undefined ? {} : { randomUuid: leasePorts.randomUuid }),
      } } : { continuationSession: namedSession }),
      // A follow-up turn retries the deployment it is on, so the provider's
      // prompt cache for the conversation is kept, before failover decides
      // whether the walk moves on. A retry is part of the visit: it charges no
      // budget, and only the request's native call cap bounds it.
      ...(followUpRetry === undefined || followUp === undefined ? {} : {
        retryWait: (data: RouterErrorData, attempt: number): number | undefined => {
          const decision = followUpRetryDecision({
            operation: followUp,
            followUp: true,
            policy: followUpRetry,
            triesOnDeployment: attempt + 1,
            nativeCalls: nativeCalls(requestBudget),
            committed: false,
            remainingMs: context.remainingMs?.() ?? null,
            failure: followUpRetryFailure(data, compiledFailure(new RouterError(data))),
          });
          return decision.action === 'retry' ? decision.waitMs : undefined;
        },
        ...(this.#ports.sleep === undefined ? {} : { sleep: this.#ports.sleep }),
      }),
      // Core owns the ordered members of this one sealed Group. It cannot
      // cross into another Group; the Engine does that only after exhaustion.
      failover: (data: RouterErrorData) => {
        // Stop at either ceiling before Core enters another member, preserving
        // the last provider failure instead of throwing a budget guard error.
        if (!attemptLeft(requestBudget, groupBudget)) return false;
        // Another domain's member may be the host that signed the refused state.
        if (spansContinuationDomains && data.kind === 'Provider' && data.signedStateRejected === true) return true;
        const failure = compiledFailure(new RouterError(data));
        return failure !== undefined && retryGroup.group.routing.withinGroupRetryableFailureClasses.includes(failure);
      },
      admitFidelity: async (decision: FidelityDecision, countingMember?: CompiledGroupMember) => {
        const prepared = candidateRequest ?? request;
        const member = candidateMember ?? countingMember;
        const slice = singleWireOperation(retryGroup.group);
        const merged = reportReasoningChanges(decisionWithProjectionDrops(prepared, decision),
          REQUESTED_REASONING.get(prepared), prepared,
          slice.providerDialectId === 'anthropic.messages' ? member?.binding.deployment : undefined);
        const servingOperation = candidateMember?.binding.deployment.operations.find((operation) => operation.operationId === slice.operationId);
        assertFidelity(root, merged, servingOperation === undefined ? undefined : memberAdmissionFor(candidateRequest ?? request, servingOperation, retryGroup.group.projectionContract.fidelityCeiling));
        if (scope === undefined && !REQUEST_DEGRADATION_SET.has(request)) REQUEST_DEGRADATION_SET.set(request, degradationSetKey(merged.degradations));
        fidelityReportHeader(merged);
        await this.#approval(root).projection.admitFidelity({ tenantId: root.tenantId, group: root.group, operation: singleWireOperation(root.group), decision: merged });
        context.signal?.throwIfAborted();
        const admitted = context.admitFidelity === undefined ? merged : await callerAdmitted(root, merged, context.admitFidelity);
        context.signal?.throwIfAborted();
        ADMITTED_DEGRADATIONS.set(candidateRequest ?? request, Object.freeze(admitted.degradations.map((loss) => structuredClone(loss))));
        context.onFidelityDecision?.(admitted);
        const omissions = REQUEST_PROJECTION_OMISSIONS.get(candidateRequest ?? request) ?? [];
        if (omissions.length > 0) {
          const report = mergeResponseProjectionReport(admitted, omissions);
          fidelityReportHeader(report);
          context.onResponseProjectionReport?.(report);
        }
        if (assertUnleasedRequest !== undefined) {
          context.signal?.throwIfAborted();
          assertCandidateInput();
        }
        return admitted;
      },
    };
  }

  #router(
    group: CompiledPublicGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    requestBudget: RequestAttemptBudget,
    groupBudget: RequestAttemptBudget,
    admittedCapability: object | undefined,
    purpose: 'execute' | 'count' = 'execute',
    scope?: ModelGroupScope,
    namedFallbackPlan?: NamedFallbackPlan,
    namedSession?: NamedFallbackObservationSession,
    countMember?: CompiledGroupMember,
    followUp = false,
  ) {
    const fileUris = context.authorizeProviderFiles === undefined ? [] : requestedProviderFileUris(request);
    let fileAccount: Promise<string | undefined> | undefined;
    const credentials = (context as CredentialContext)[REQUEST_CREDENTIALS];
    const pin = credentials?.continuation;
    const pinnedDeploymentId = pin?.deploymentId ?? (context.requiredServingReceipt?.kind === 'provider-managed' ? context.requiredServingReceipt.dispatch.deploymentId : context.requiredServingReceipt?.serving.deploymentId);
    // The caller's order ranks this Group's members; everything after only filters.
    const capable = countMember === undefined ? orderByProviders(this.#capableMembers(group, request, pinnedDeploymentId), context.providerOrder, memberProvider) : [countMember];
    if (capable.length === 0) {
      const refusal = this.#capabilityRefusal(group, request, scope?.handle.publicModelId);
      if (refusal !== undefined) throw refusal;
      throw unsupportedRequestError(`Group ${group.group.groupId} has no member admitting the complete request`);
    }
    const eligible = capable.filter((member) => this.#dispatchable(context, group.tenantId, member.binding.deployment));
    if (eligible.length === 0) {
      assertProviderConfinement(context, capable.map((member) => member.binding.deployment), request, this.#pinAlternativesIn(group.tenantId, context, () => (
        scope === undefined && pinnedDeploymentId === undefined && countMember === undefined ? this.#readyMemberRefusal(group, request, context, purpose) : undefined
      )));
      const refusal = this.#capabilityRefusal(group, request, scope?.handle.publicModelId);
      if (refusal !== undefined) throw refusal;
      const effortRefusal = pinnedDeploymentId === undefined ? this.#reachableEffortRefusal(group, request, context) : undefined;
      if (effortRefusal !== undefined) throw effortRefusal;
      if (capable.some((member) => excludesProvider(context, member.binding.deployment))) throw new CompiledProviderExcludedError();
      const readyRefusal = scope === undefined && pinnedDeploymentId === undefined && countMember === undefined ? this.#readyMemberRefusal(group, request, context, purpose) : undefined;
      if (readyRefusal !== undefined) throw readyRefusal;
      throw pinnedDeploymentId === undefined ? new CompiledModelUnavailableError(`Group ${group.group.groupId} has no credential-ready deployment with valid endpoint configuration`) : new CompiledGroupError('compiled continuation target deployment is unavailable', { kind: 'NotFound' });
    }
    // A deployment receipt without an admitted key pin cannot choose among a pool.
    if (pinnedDeploymentId !== undefined && pin?.credentialAffinity === undefined && eligible.some((member) => this.#pooled(context, group.tenantId, member.binding.deployment))) {
      throw new CompiledGroupError('compiled continuation target deployment is unavailable', { kind: 'NotFound' });
    }
    // A continuation stays on its serving member, and a count names the first
    // authored one, whatever their keys' health.
    const health = this.#ports.health;
    // A pooled deployment whose every key the call tried in an earlier Group is
    // passed over: no provider call and no attempt.
    const open = eligible.filter((member) => this.#keyLeft(context, group.tenantId, member.binding.deployment));
    // A fallback Group like this is passed over before it is entered; a ModelGroup's walk moves on from this refusal.
    if (open.length === 0) throw unsupportedRequestError(`Group ${group.group.groupId} has no provider key this request has not tried`);
    // A count and a continuation ignore key cooling. Key health is read only where a member's slot is pooled.
    const strategyMembers = purpose === 'count' ? open.slice(0, 1)
      : pinnedDeploymentId !== undefined || health === undefined || !open.some((member) => this.#pooled(context, group.tenantId, member.binding.deployment))
        ? open : this.#keyCoolingMembers(group, open, context, health);
    const fitted = fitPreferredMembers(request, strategyMembers, { purpose, pinnedDeploymentId, lookupReferences: context.lookupReferences });
    // A member the plan passed over for not offering the fallback is left
    // out; any other member outside the plan is refused.
    const members = namedFallbackPlan?.passedOver === undefined ? fitted : fitted.filter((member) => !namedFallbackPlan.passedOver!.has(member.binding));
    if (namedFallbackPlan !== undefined && (members.length === 0 || members.some((member) => !namedFallbackPlan.members.some((entry) => entry.primary === member.binding)))) throw unsupportedRequestError('native fallback dispatch is outside the admitted member set');
    // A request moves to the deployment's next key only on a failure about the
    // key, of a class this Group retries, while an attempt is left in both
    // budgets. The move spends that attempt: pools add none.
    const mayMoveKey = (error: unknown): boolean => {
      const failure = keyMoveFailure(error);
      return pin === undefined && keyScopedFailure(error) && failure !== undefined
        && group.group.routing.withinGroupRetryableFailureClasses.includes(failure)
        && context.signal?.aborted !== true
        && attemptLeft(requestBudget, groupBudget);
    };
    const routes = members.map((member) => {
        const enabled = this.#keyOrder(context, group.tenantId, member.binding.deployment);
        const tracksAffinity = this.#tracksCredentialAffinity(group.tenantId, member.binding.deployment);
        // The route starts on, and moves over, the keys the call has not signed with yet, in the call's order.
        const tried = this.#triedKeys(context, group.tenantId, member.binding.deployment);
        // The keys this route has signed a provider request with.
        const signed = new Set<string>();
        const untried = (order: readonly EnabledCredentialCandidate[]): readonly EnabledCredentialCandidate[] =>
          order.filter((key) => tried?.has(key.candidateId) !== true).map((key) => ({
            ...key,
            authorizer: (operation) => {
              const authorize = key.authorizer(operation);
              return async (request, signing) => {
                try { context.onProviderKeyAttempt?.(); } catch { /* observation cannot change execution */ }
                tried?.add(key.candidateId);
                const headers = await authorize(request, signing);
                signed.add(key.candidateId);
                const identity = Object.freeze({
                  id: key.candidateId, slot: member.binding.deployment.credentialResolverRef.reference, origin: key.origin,
                });
                credentials?.signed.set(member.deploymentId, {
                  key: identity,
                  ...(tracksAffinity ? { credentialAffinity: await keyAffinity(member.binding.deployment, key) } : {}),
                });
                try { context.onProviderKeySigned?.(identity); } catch { /* observation cannot change execution */ }
                return headers;
              };
            },
          }));
        // An attempt reports an outcome only for a key that has signed: one that ends before that, whatever it
        // throws, says nothing of the key.
        const reportOf = (key: EnabledCredentialCandidate, report: KeyAttempt): KeyAttempt => (outcome) => report(signed.has(key.candidateId) ? outcome : undefined);
        const keys = enabled === undefined ? undefined : untried(enabled);
        const memberOperation = member.binding.deployment.operations.find((operation) => operation.operationId === singleWireOperation(group.group).operationId);
        const emulatesStop = memberOperation !== undefined && emulatesStopSequences(memberOperation);
        const compiledRoute = (authentication: CompiledAuthenticationResolver) => createCompiledRoute(member.binding, {
          operationId: singleWireOperation(group.group).operationId,
          authentication: fileUris.length === 0 ? authentication : {
            ...authentication,
            resolve: (identity, operation, onCredentialSigned) => {
              const authorize = authentication.resolve(identity, operation, onCredentialSigned);
              return async (request, signing) => {
                const account = await (fileAccount ??= context.authorizeProviderFiles!(fileUris));
                return (account === undefined ? authorize : requireProviderFileAccount(authorize, account))(request, signing);
              };
            },
          },
          ...(context.onCredentialSigned === undefined ? {} : { onCredentialSigned: context.onCredentialSigned }),
          ...(this.#ports.slotResolver === undefined ? {} : { slotResolver: this.#ports.slotResolver }),
          ...(this.#ports.fetchImpl === undefined ? {} : { fetchImpl: this.#ports.fetchImpl }),
          ...(this.#ports.keepRaw === undefined ? {} : { keepRaw: this.#ports.keepRaw }),
          ...(this.#ports.documentFetch === undefined ? {} : { documentFetch: this.#ports.documentFetch }),
        });
        const routeFor = (authentication: CompiledAuthenticationResolver) => {
          const route = compiledRoute(authentication);
          return emulatesStop ? { ...route, provider: stopEmulatingProvider(route.provider) } : route;
        };
        // A count names the first key, as it names the first member, and takes no turn.
        const several = keys !== undefined && keys.length > 1 && purpose !== 'count';
        const rotating = several && this.#requestCandidates(context, group.tenantId, member.binding.deployment)?.strategy === 'rotate';
        // Key health applies where the slot is pooled and the host tracks health.
        const keyHealth = tried === undefined || pin !== undefined ? undefined : health;
        const idsOf = (key: EnabledCredentialCandidate) => keyHealthIds(group.tenantId, member.binding.deployment, key);
        // What holds a key back before it is picked, read without claiming its trial.
        const heldBack = (key: EnabledCredentialCandidate): boolean => {
          const state = keyRouteHealth(keyHealth!.snapshot(), idsOf(key));
          return tried!.has(key.candidateId) || state.until !== undefined || state.held;
        };
        // The call takes its turn when it first signs for this deployment, so a deployment it never reaches loses none.
        let turn = rotating ? undefined : keys;
        const order = (): readonly EnabledCredentialCandidate[] => turn ??= untried(this.#turnOrder(context, group.tenantId, member.binding.deployment, enabled!,
          keyHealth === undefined ? undefined : (key) => !heldBack(key)));
        // The next key in the call's order it has not signed with, that is not cooling, and whose trial no other
        // attempt holds. Passing a key over marks it neither tried nor picked.
        const picked = new Set<string>();
        const pick = (): { readonly key: EnabledCredentialCandidate; readonly report: KeyAttempt } | undefined => {
          const snapshot = keyHealth!.snapshot();
          for (const key of order()) {
            if (tried!.has(key.candidateId) || picked.has(key.candidateId)) continue;
            const ids = idsOf(key);
            const state = keyRouteHealth(snapshot, ids);
            if (state.until !== undefined) continue;
            const report = keyHealth!.attemptKey({ ...ids, claims: true });
            if (report === undefined) continue;
            picked.add(key.candidateId);
            return { key, report: reportOf(key, report) };
          }
          return undefined;
        };
        let first: ReturnType<typeof pick>;
        const tracked = keyHealth !== undefined && purpose !== 'count';
        const route = routeFor(keys === undefined ? this.#ports.authentication
          : tracked ? firstSigningAuthentication(() => first!.key)
            : rotating ? firstSigningAuthentication(() => order()[0]!) : candidateAuthentication(keys[0]!));
        const analyzeRequest = route.provider.analyzeRequest;
        const charge = (): void => chargeAttempt(requestBudget, groupBudget);
        const keyed = tracked
          ? candidateProvider(route.provider, () => ({
              report: first?.report,
              next: () => {
                const next = pick();
                if (next === undefined) return undefined;
                try {
                  return { provider: routeFor(candidateAuthentication(next.key)).provider, report: next.report };
                } catch (error) {
                  next.report();
                  throw error;
                }
              },
            }), mayMoveKey, charge, context.onProviderKeyRetry)
          : keyHealth !== undefined ? countingProvider(route.provider, () => {
              const report = keyHealth.attemptKey({ ...idsOf(keys![0]!), claims: false });
              return report === undefined ? undefined : reportOf(keys![0]!, report);
            })
            : !several ? route.provider
              : candidateProvider(route.provider, () => {
                  let key = 0;
                  return { report: undefined, next: () => (key += 1) < keys.length ? { provider: routeFor(candidateAuthentication(order()[key]!)).provider, report: undefined } : undefined };
                }, mayMoveKey, charge, context.onProviderKeyRetry);
        // The pick is made as the attempt is reserved. With no key left the deployment refuses the request before it
        // is sent, and core then moves on from it only where an earlier deployment of this Group has failed; on a
        // retry in place, only where failover moves on from the failure the retry followed.
        const pickKey = !tracked ? undefined : (): (() => void) => {
          first = pick();
          if (first === undefined) throw markCandidateLocalRefusal(keyCoolingRefusal(group.group.publicModelId, `Group ${group.group.groupId}`));
          const { report } = first;
          return () => report();
        };
        const deploymentRoute = {
          ...route,
          provider: budgetedProvider({ ...keyed, analyzeRequest: (input, policy) => {
            if (purpose === 'count') carryRequestAdmission(request, input);
            if (analyzeRequest === undefined) throw new CompiledGroupError('compiled provider requires an analyzer');
            approvedCompiledRequestGuard(member.binding, singleWireOperation(group.group).operationId)(input);
            if (!this.#memberAdmits(group, member, input)) return {
              policy: policy ?? 'strict', fidelity: 'unsupported', issues: [{ path: '$', feature: 'compiled member request behavior', fidelity: 'unsupported', reason: 'selected member does not admit the complete materialized request' }], degradations: [], features: new Set(),
            };
            const analysis = analyzeRequest.call(route.provider, input, policy);
            const reported = purpose === 'execute' && scope === undefined ? REQUEST_DEGRADATION_SET.get(request) : undefined;
            if (reported !== undefined && analysis.fidelity !== 'unsupported' && degradationSetKey(candidateDegradations(input, analysis.degradations)) !== reported) return {
              policy: policy ?? 'strict', fidelity: 'unsupported', issues: [{ path: '$', feature: 'compiled member fidelity report', fidelity: 'unsupported', reason: 'this member would report different degradations than the request\'s first attempt' }], degradations: [], features: new Set(),
            };
            const selected = EFFORT_SELECTED_BY_ROUTER.get(input);
            if (selected !== undefined) return { ...analysis, issues: [...analysis.issues, effortSelectedByRouterIssue(selected)] };
            return EFFORT_NOT_SET_BY_ROUTER.has(input) ? { ...analysis, issues: [...analysis.issues, EFFORT_NOT_SET_BY_ROUTER_ISSUE] } : analysis;
          } }, requestBudget, groupBudget, {
            clientDialectId: group.group.clientDialectId,
          requestContractId: group.group.projectionContract.requestContractId,
          }, route.model, admittedCapability, () => { if (scope !== undefined) scope.lastDeployment = member.binding.deployment; }, (input) => {
            const admitted = ADMITTED_DEGRADATIONS.get(input) ?? (purpose === 'count' ? ADMITTED_DEGRADATIONS.get(request) : undefined) ?? [];
            if (!this.#memberAdmits(group, member, input, admitted)) throw markCandidateLocalRefusal(unsupportedRequestError('selected member no longer admits the complete request'));
            if (namedFallbackPlan === undefined) return;
            if (nativeRequestPreservationCapability(input) !== namedFallbackPlan.capability) throw unsupportedRequestError('native fallback admission capability changed before dispatch');
            const current = compiledAnthropicFallbackIntent(input, namedFallbackPlan.association);
            if (current?.kind !== namedFallbackPlan.kind || current.kind === 'named' && current.targets.length !== namedFallbackPlan.targets.length) throw unsupportedRequestError('native fallback admitted intent changed before dispatch');
            const primary = member.binding.deployment;
            const planned = namedFallbackPlan.members.find((entry) => entry.primary === member.binding);
            for (const [index, binding] of (planned?.targets ?? []).entries()) {
              const targetGroup = namedFallbackPlan.targetGroups.get(binding);
              if (targetGroup === undefined) throw unsupportedRequestError('native fallback target approval is missing');
              const effective = analyzeCompiledAnthropicFallbackRequest(input, namedFallbackPlan.association, index, {
                model: primary.upstreamModelId,
                ...(primary.limits.maxOutputTokens === undefined ? {} : { ceiling: primary.limits.maxOutputTokens }),
                messagesWire: deploymentMessagesWire(primary),
              });
              approvedCompiledRequestGuard(binding, singleWireOperation(targetGroup.group).operationId)(effective);
            }
          }, namedSession === undefined ? undefined : { session: namedSession, binding: member.binding },
          purpose === 'count' ? undefined : this.#documentPreparation(group, member), pickKey,
          context.searchReplay !== undefined && memberOperation?.providerDialectId === 'anthropic.messages'
            && request.tools?.some((tool) => tool.type === 'web_search')
            ? () => context.searchReplay!(member.deploymentId) : undefined),
          // Trusted execution uses this opaque id for the serving receipt;
          // it is not public routing authority.
          deploymentId: member.deploymentId,
        };
        namedSession?.register(member.binding, responseContinuationTarget(deploymentRoute));
        return deploymentRoute;
      });
    // A follow-up turn may call a deployment more than once: `#callOptions`
    // decides each retry. A provider running its own fallback chain is not
    // retried in place, and nothing else is.
    const tracksAffinity = members.some((member) => this.#tracksCredentialAffinity(group.tenantId, member.binding.deployment));
    const followUpRetry = followUp && purpose === 'execute' && namedFallbackPlan === undefined && !tracksAffinity ? group.group.routingStrategy.followUpRetry : undefined;
    return createRouter({
      routes,
      retries: { maxAttempts: followUpRetry?.attemptsPerDeployment ?? 1 },
    });
  }

  async #beginToolCustody(
    root: CompiledPublicGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    scope?: ModelGroupScope,
  ): Promise<CompiledToolCustodyTransaction | undefined> {
    const storage = context.publicToolReplayStorage;
    if (storage === undefined || !supportsCompiledToolCustody(root)) return undefined;
    if (storage.ownerKey !== context.ownerKey) throw unsupportedRequestError('public tool custody owner differs from execution owner');
    if (!requiresCompiledToolCustody(request)) return undefined;
    // Admission remains before reservation and all credential/route activity.
    const admitted = scope?.preparedRequest ?? this.#preparedRequest(root, request);
    const leasePorts = (scope?.router ?? this).#ports;
    const custody = await beginCompiledToolCustody({
      group: root, request: admitted, ownerKey: context.ownerKey, publicToolStore: storage.store,
      nativeContinuationStore: routerContinuationStore(leasePorts.continuationStore, scope?.handle),
      ...(scope === undefined ? {} : { modelGroup: scope.handle }),
      continuationNamespace: scope === undefined ? continuationNamespace(root, singleWireOperation(root.group)) : modelGroupNamespace(scope.handle),
      now: leasePorts.now ?? storage.now,
      leaseTtlMs: Math.min(
        singleWireOperation(root.group).replayRetentionMs ?? (leasePorts.leaseTtlMs ?? 5 * 60_000),
        leasePorts.continuationStorageTtlMs ?? Number.POSITIVE_INFINITY,
        storage.ttlMs,
      ),
    });
    carryRequestAdmission(admitted, custody.request);
    return custody;
  }

  #toolCustodyContext(group: CompiledPublicGroup, context: CompiledExecutionContext, custody: CompiledToolCustodyTransaction | undefined): CompiledExecutionContext {
    const restored = custody?.requiredServingReceipt;
    if (restored === undefined) return context;
    const previous = context.requiredServingReceipt;
    if (previous !== undefined
      && this.#approval(group).members.some((member) => this.#tracksCredentialAffinity(group.tenantId, member.binding.deployment))
      && (previous.kind === 'provider-managed' || !sameCredentialPin(previous.serving, restored.serving))) {
      throw affinityRefusal('router.continuation.affinity_conflict', '$', 'The stored response and tool history name different provider deployments or credentials.');
    }
    return { ...context, requiredServingReceipt: restored };
  }

  async respondProjected(target: CompiledPublicTarget, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<CompiledProjectedResponse> {
    assertCanonicalRequestBounds(request);
    context = snapshotExecutionContext(context);
    if (target instanceof CompiledPublicModelGroup) {
      this.#assertPinServable(target, context, request);
      return this.#walkModelGroup(target, request, context, true, (candidate, candidateRequest, scope, candidateContext) => (
        this.#own(candidate).#respondProjectedGroup(candidate, candidateRequest, candidateContext, scope)
      ));
    }
    target = await this.#servingTransport(target, request, context);
    this.#assertPinServable(target, context, request);
    if (storedTurnTooLarge(target, context)) throw new ResponseContinuationInputTooLargeError();
    return this.#respondProjectedGroup(target, request, context);
  }

  #publishUnleasedToolCalls(result: ModelInvocationResult, context: CompiledExecutionContext): void {
    if (!this.#unleasedResults.delete(result)) return;
    context.signal?.throwIfAborted();
    this.#notifyUnleasedToolCallsServed(context);
  }

  #notifyUnleasedToolCallsServed(context: CompiledExecutionContext): void {
    try {
      context.onUnleasedToolCallsServed?.();
    } catch {
      // Gateway metadata observations cannot reject a served invocation.
    }
  }

  async #respondProjectedGroup(
    group: CompiledPublicGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    scope?: ModelGroupScope,
  ): Promise<CompiledProjectedResponse> {
    const root = this.#admitted(group);
    const custody = await this.#beginToolCustody(root, request, context, scope);
    let receipt: CompiledServingReceipt | undefined;
    let admittedDecision: FidelityDecision | undefined;
    try {
      const nativeResult = await this.#respond(root, custody?.request ?? request, {
        ...this.#toolCustodyContext(root, context, custody),
        onServingReceipt: (value) => { receipt = value; context.onServingReceipt?.(value); },
        onFidelityDecision: (value) => { admittedDecision = value; context.onFidelityDecision?.(value); },
        onResponseProjectionReport: (value) => { admittedDecision = value; context.onResponseProjectionReport?.(value); },
      }, custody, scope, true);
      const named = this.#namedResults.get(nativeResult);
      if (custody === undefined) {
        const serving = receipt === undefined || receipt.kind === 'provider-managed' ? undefined : this.#byId.get(receipt.serving.groupId);
        const policy = serving === undefined ? [] : responseProjectionPolicy(root.group, serving.group);
        // Native generation is complete: projection/report errors cannot restart a ModelGroup walk.
        if (policy.length > 0 && scope !== undefined) scope.committed = true;
        const carrier = serving === undefined || receipt === undefined || receipt.kind === 'provider-managed' ? undefined : servingResponseCarrier(serving, receipt.serving.deploymentId);
        const { publicResult, degradations } = projectResponseOutput(nativeResult, policy, carrier, admittedDecision?.policy);
        if (degradations.length > 0) {
          if (admittedDecision === undefined) throw new CompiledGroupError('response projection has no admitted request decision');
          const report = mergeResponseProjectionReport(admittedDecision, degradations);
          fidelityReportHeader(report);
          context.onResponseProjectionReport?.(report);
        }
        if (named === undefined) this.#publishUnleasedToolCalls(nativeResult, context);
        const finalizeNativeResponseObject = named === undefined ? undefined : async (finalView: ModelInvocationResult) => {
          const body = await named.finalizeNativeResponseObject(finalView);
          this.#publishUnleasedToolCalls(nativeResult, context);
          return body;
        };
        return { nativeResult, publicResult, ...(finalizeNativeResponseObject === undefined ? {} : {
          finalizeNativeResponseObject,
          finalizeNativeResponse: async (finalView: ModelInvocationResult) => JSON.stringify(await finalizeNativeResponseObject(finalView)),
        }) };
      }
      context.signal?.throwIfAborted();
      if (receipt === undefined) throw new CompiledGroupError('tool custody response has no serving receipt');
      const finalized = await custody.finalize({ result: nativeResult, servingReceipt: receipt });
      context.signal?.throwIfAborted();
      const publicResult = projectPublicToolResult(finalized);
      this.#publishUnleasedToolCalls(nativeResult, context);
      return { nativeResult, publicResult };
    } finally { await custody?.release(); }
  }

  #preparedCustodyRequest(root: CompiledPublicGroup, custody: CompiledToolCustodyTransaction): CanonicalResponseRequest {
    // The public envelope was already canonicalized before custody lookup.
    // Re-running a source fingerprint check after trusted history restoration
    // would mistake the private native history for caller-authored input.
    const slice = singleWireOperation(root.group);
    const request = carryRequestAdmission(custody.request, assertedRequest(root, slice, custody.request));
    assertProviderContinuationMetadata(request);
    assertRoundtripToolControls(root, slice, request);
    this.#publicRequestBehavior(root, slice, request);
    assertCanonicalResponseRequest(request);
    return request;
  }

  async respond(target: CompiledPublicTarget, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<ModelInvocationResult> {
    assertCanonicalRequestBounds(request);
    context = snapshotExecutionContext(context);
    if (target instanceof CompiledPublicModelGroup) {
      this.#assertPinServable(target, context, request);
      return this.#walkModelGroup(target, request, context, false, (candidate, candidateRequest, scope, candidateContext) => (
        this.#own(candidate).#respond(candidate, candidateRequest, candidateContext, undefined, scope)
      ));
    }
    target = await this.#servingTransport(target, request, context);
    this.#assertPinServable(target, context, request);
    if (storedTurnTooLarge(target, context)) throw new ResponseContinuationInputTooLargeError();
    return this.#respond(target, request, context);
  }

  /**
   * Count the input tokens this Group's first eligible deployment would be
   * sent, after the same admission and projection as `respond`. Fallback
   * Groups are not consulted: nothing is generated, so nothing can fail over.
   * Nothing is stored either, so no tool custody or continuation is restored:
   * a turn that replays private tool history is counted in its public form.
   * A ModelGroup counts against its first candidate in authored order whose
   * count is not refused as a request it cannot serve, so the count may come
   * from a different tokenizer than the model that later serves the request.
   * A count spends no native attempt, so any such refusal moves on.
   */
  async countTokens(target: CompiledPublicTarget, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<CompiledInputTokenCount> {
    assertCanonicalRequestBounds(request);
    context = snapshotExecutionContext(context);
    if (!(target instanceof CompiledPublicModelGroup)) {
      const root = await this.#servingTransport(target, request, context);
      this.#assertPinServable(root, context, request, 'count');
      return this.#countPreparedTokens(root, this.#preparedRequest(root, request), context);
    }
    this.#assertPinServable(target, context, request, 'count');
    const approved = this.#admittedModelGroup(target, context);
    this.#assertSearchOrigin(approved.candidates, request, context, approved.modelGroup);
    const requested = request.fidelity ?? 'strict';
    const pinned = context.requiredServingReceipt === undefined ? undefined : this.#validateModelGroupReceipt(target, context.requiredServingReceipt).candidate;
    let firstRefusal: unknown;
    // Each candidate's refusal, in authored order, or the request its keyless
    // admitting members would count. Once readiness has been read, the first
    // refusal from a candidate this call can dispatch to answers in place of
    // those missing keys, as it does for respond and stream.
    const walked: { readonly owner: CompiledGroupConfiguration; readonly candidate: CompiledPublicGroup; readonly context: CredentialContext; readonly refusal?: unknown; readonly prepared?: CanonicalResponseRequest }[] = [];
    let unavailable = false;
    let excluded = false;
    let confined: CompiledProviderConfinementError | undefined;
    for (const candidate of approved.candidates) {
      if (pinned !== undefined && candidate !== pinned) continue;
      const { policy, request: candidateRequest } = candidateAdmission(candidate, request);
      const candidateContext = modelGroupProviderContext(approved.modelGroup, candidate, context);
      const owner = this.#own(candidate);
      try {
        if (policy === undefined) throw unsupportedRequestError(`Group ${candidate.group.groupId} rejects fidelity policy ${requested}`);
        return await owner.#countPreparedTokens(candidate, this.#preparedRequest(candidate, candidateRequest), candidateContext, target, context, this);
      } catch (error) {
        if (error instanceof CompiledProviderConfinementError) { confined ??= error; continue; }
        if (error instanceof CompiledProviderExcludedError) { excluded = true; continue; }
        if (error instanceof CompiledGroupError && error.kind === 'NotFound') {
          unavailable = true;
          if (policy !== undefined) walked.push({ owner, candidate, context: candidateContext, prepared: this.#preparedRequest(candidate, candidateRequest) });
          continue;
        }
        if (!admissionRefusal(error)) throw error;
        firstRefusal ??= error;
        walked.push({ owner, candidate, context: candidateContext, refusal: error });
      }
    }
    // As the plan for respond and stream: once exclusion emptied a candidate
    // that admitted the count, the exclusion outranks readiness and another
    // candidate's refusal.
    if (confined !== undefined) throw confined;
    if (excluded) throw new CompiledProviderExcludedError();
    if (unavailable) {
      for (const entry of pinned === undefined ? walked : []) {
        const refusal = entry.prepared !== undefined ? entry.owner.#readyMemberRefusal(entry.candidate, entry.prepared, entry.context, 'count')
          : entry.owner.#eligibleMembers(entry.candidate, entry.context).length > 0 ? entry.refusal : undefined;
        if (refusal !== undefined) throw addressedRefusal(refusal, target.publicModelId);
      }
      throw new CompiledModelUnavailableError('no credential-ready count candidate with valid endpoint configuration');
    }
    throw addressedRefusal(firstRefusal, target.publicModelId);
  }

  async #countPreparedTokens(
    root: CompiledPublicGroup,
    publicRequest: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    modelGroup?: CompiledPublicModelGroup,
    modelGroupContext?: CredentialContext,
    router: CompiledGroupConfiguration = this,
  ): Promise<CompiledInputTokenCount> {
    const serving = context.requiredServingReceipt === undefined ? root : modelGroup === undefined
      ? this.#validateServingReceipt(root, context.requiredServingReceipt)
      : router.#validateModelGroupReceipt(modelGroup, context.requiredServingReceipt).serving;
    const receipt = context.requiredServingReceipt;
    const pinnedDeploymentId = receipt?.kind === 'provider-managed' ? receipt.dispatch.deploymentId : receipt?.serving.deploymentId;
    // A count binds file references as execution does, in the same order, so
    // it never counts on an account that could not serve them.
    const approved = modelGroup === undefined ? undefined : router.#admittedModelGroup(modelGroup);
    const bindFileReferences = () => router.#bindFileReferences(approved?.candidates ?? [root], publicRequest, modelGroupContext ?? context,
      pinnedDeploymentId === undefined ? {} : { deploymentId: pinnedDeploymentId }, approved?.modelGroup);
    if (pinnedDeploymentId !== undefined) bindFileReferences();
    // A count names the first member of the caller's order that can count it.
    const capable = orderByProviders(this.#capableMembers(serving, publicRequest, pinnedDeploymentId, context, 'count'), context.providerOrder, memberProvider);
    if (pinnedDeploymentId === undefined) bindFileReferences();
    const members = capable.filter((candidate) => this.#dispatchable(context, root.tenantId, candidate.binding.deployment));
    if (members.length === 0) {
      assertProviderConfinement(context, capable.map((member) => member.binding.deployment), publicRequest, this.#pinAlternativesIn(root.tenantId, context, () => (
        modelGroup === undefined && pinnedDeploymentId === undefined ? this.#readyMemberRefusal(serving, publicRequest, context, 'count') : undefined
      )));
      if (capable.length === 0) {
        const refusal = this.#capabilityRefusal(serving, publicRequest, modelGroup?.publicModelId);
        if (refusal !== undefined) throw refusal;
        throw unsupportedRequestError('no member admits the complete count request');
      }
      const refusal = this.#capabilityRefusal(serving, publicRequest, modelGroup?.publicModelId);
      if (refusal !== undefined && this.#eligibleMembers(root, context).length > 0) throw refusal;
      // A ModelGroup count moves on to its next candidate, and names the exclusion only if none counts.
      if (capable.some((candidate) => excludesProvider(context, candidate.binding.deployment))) throw new CompiledProviderExcludedError();
      const readyRefusal = modelGroup === undefined && pinnedDeploymentId === undefined ? this.#readyMemberRefusal(serving, publicRequest, context, 'count') : undefined;
      if (readyRefusal !== undefined) throw readyRefusal;
      throw new CompiledModelUnavailableError('no credential-ready count deployment with valid endpoint configuration');
    }
    let firstUnsupported: unknown;
    for (const member of members) {
      const preparedRequest = this.#prepareMemberRequest(serving, member, publicRequest, 'count');
      assertPreservedFor(preparedRequest, root, modelGroup?.publicModelId ?? root.group.publicModelId);
      if (singleWireOperation(root.group).providerDialectId === 'anthropic.messages') assertCompiledAnthropicCountControls(preparedRequest, { clientDialectId: root.group.clientDialectId, requestContractId: singleWireOperation(root.group).requestContractId });
      const admittedCapability = nativeRequestPreservationCapability(preparedRequest);
      const budget: RequestAttemptBudget = { maximum: root.group.totalNativeAttemptCeiling, used: 0 };
      const groupBudget: RequestAttemptBudget = { maximum: root.group.totalNativeAttemptCeiling, used: 0 };
      const options = this.#callOptions(root, root, budget, groupBudget, context, preparedRequest);
      const router = this.#router(serving, preparedRequest, context, budget, groupBudget, admittedCapability, 'count', undefined, undefined, undefined, member);
      let unsupported = false;
      // A caller's admission may raise the count's policy to strict.
      let raised: FidelityPolicy | undefined;
      const routes = router.routes.map((route) => ({ ...route, provider: { ...route.provider,
        analyzeRequest: (input: CanonicalResponseRequest, policy?: FidelityPolicy) => {
          const analysis = route.provider.analyzeRequest!(input, policy);
          unsupported = analysis.fidelity === 'unsupported';
          return analysis;
        },
      } }));
      try {
        const counted = await countInputTokens({ ...router, routes }, preparedRequest, {
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(context.remainingMs === undefined ? {} : { remainingMs: context.remainingMs }),
          ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
          ...(options.promptCachePlacement === undefined ? {} : { promptCachePlacement: options.promptCachePlacement }),
          admitFidelity: async (decision: FidelityDecision) => {
            const admitted = await options.admitFidelity(decision, member);
            if (admitted.policy !== decision.policy) raised = admitted.policy;
            return admitted;
          },
        });
        return { inputTokens: counted.inputTokens, estimated: counted.estimated, policy: raised ?? admittedFidelityPolicy(root, publicRequest.fidelity) };
      } catch (error) {
        // Only analyzer refusal advances the authored walk. Transport failures
        // retain Core's count-estimator and request-refusal semantics.
        if (!unsupported) throw error;
        firstUnsupported ??= error;
      }
    }
    throw firstUnsupported;
  }

  /** What every Group execution admits once its request is prepared: preservation, continuation, its pin and its budget. */
  async #admitExecution(
    root: CompiledPublicGroup,
    preparedRequest: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    scope: ModelGroupScope | undefined,
    originalRequest: CanonicalResponseRequest,
    custody: CompiledToolCustodyTransaction | undefined,
  ): Promise<{
    readonly unleasedToolCalls: boolean;
    readonly partialToolCallHit: boolean;
    readonly assertUnleasedRequest?: () => void;
    readonly admittedCapability: ReturnType<typeof nativeRequestPreservationCapability>;
    readonly pinnedServing: CompiledPublicGroup | undefined;
    readonly namedFallbackPlan: NamedFallbackPlan | undefined;
    readonly nativeWitness: NativeFallbackWitness | undefined;
    readonly budget: RequestAttemptBudget;
    /** The request carries state from an earlier turn, so a failing deployment is retried in place before the walk moves on. */
    readonly followUp: boolean;
  }> {
    assertPreservedFor(preparedRequest, root, scope?.handle.publicModelId ?? root.group.publicModelId);
    const pinnedDeploymentId = context.requiredServingReceipt?.kind === 'provider-managed' ? context.requiredServingReceipt.dispatch.deploymentId : context.requiredServingReceipt?.serving.deploymentId;
    const target = this.#pinnedServing(root, context, scope) ?? root;
    // A ModelGroup bound its file references across every candidate when it
    // planned. A Group binds them after the input refusals a model owes its
    // caller, except that a continuation pinned where they cannot be read
    // conflicts first, since its pin cannot move.
    const bindFileReferences = () => this.#bindFileReferences([root], preparedRequest, context, pinnedDeploymentId === undefined ? {} : { deploymentId: pinnedDeploymentId });
    if (scope === undefined && pinnedDeploymentId !== undefined) bindFileReferences();
    const capable = this.#capableMembers(target, preparedRequest, pinnedDeploymentId, context);
    if (capable.length === 0) {
      const refusal = this.#capabilityRefusal(target, preparedRequest, scope?.handle.publicModelId);
      if (refusal !== undefined) throw refusal;
      throw unsupportedRequestError(`Group ${target.group.groupId} has no member admitting the complete request`);
    }
    if (scope === undefined && pinnedDeploymentId === undefined) bindFileReferences();
    if (!capable.some((member) => this.#dispatchable(context, target.tenantId, member.binding.deployment))) {
      assertProviderConfinement(context, capable.map((member) => member.binding.deployment), preparedRequest, this.#pinAlternativesIn(target.tenantId, context, () => (
        scope === undefined && pinnedDeploymentId === undefined ? this.#readyMemberRefusal(target, preparedRequest, context) : undefined
      )));
      // Preserve the image or file refusal when the public Group is available
      // but no admitted member is ready. An entirely unavailable Group or a
      // capable but unavailable pin retains NotFound, without moving readiness
      // ahead of whole-member admission; exclusion names itself instead.
      const refusal = pinnedDeploymentId === undefined ? this.#capabilityRefusal(target, preparedRequest, scope?.handle.publicModelId) : undefined;
      if (refusal !== undefined && this.#eligibleMembers(root, context).length > 0) throw refusal;
      const effortRefusal = pinnedDeploymentId === undefined ? this.#reachableEffortRefusal(target, preparedRequest, context) : undefined;
      if (effortRefusal !== undefined) throw effortRefusal;
      if (capable.some((member) => excludesProvider(context, member.binding.deployment))) throw new CompiledProviderExcludedError();
      const readyRefusal = scope === undefined && pinnedDeploymentId === undefined ? this.#readyMemberRefusal(target, preparedRequest, context) : undefined;
      if (readyRefusal !== undefined) throw readyRefusal;
      throw pinnedDeploymentId === undefined ? new CompiledModelUnavailableError(`Group ${target.group.groupId} has no credential-ready deployment with valid endpoint configuration`) : new CompiledGroupError('compiled native continuation target is unavailable', { kind: 'NotFound' });
    }
    const namedFallbackPlan = scope?.namedFallbackPlan ?? this.#namedFallbackAdmission(root, preparedRequest, context);
    const leasePorts = (scope?.router ?? this).#ports;
    const nativeWitness = namedFallbackPlan === undefined ? undefined : new NativeFallbackWitness({
      request: preparedRequest, association: namedFallbackPlan.association, authorityDigest: root.configurationContentDigest,
      members: namedFallbackPlan.members, store: routerContinuationStore(leasePorts.continuationStore, scope?.handle), ownerKey: context.ownerKey,
      namespace: scope === undefined ? continuationNamespace(root, singleWireOperation(root.group)) : modelGroupNamespace(scope.handle),
      now: leasePorts.now ?? Date.now,
      ttlMs: Math.min(singleWireOperation(root.group).replayRetentionMs ?? leasePorts.leaseTtlMs ?? 5 * 60_000, leasePorts.continuationStorageTtlMs ?? Number.POSITIVE_INFINITY),
      randomUuid: leasePorts.randomUuid ?? (() => crypto.randomUUID()),
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      ...(context.lookupReferences === undefined ? {} : { lookupReferences: context.lookupReferences }),
    });
    const facts = () => canonicalStringify({ input: originalRequest.input, preparedInput: preparedRequest.input,
      ...(originalRequest.instructions === undefined ? {} : { instructions: originalRequest.instructions }),
      ...(preparedRequest.instructions === undefined ? {} : { preparedInstructions: preparedRequest.instructions }),
      references: context.lookupReferences ?? [],
    });
    const capturedFacts = facts();
    const assertUnleasedRequest = () => {
      if (facts() !== capturedFacts) throw new CompiledGroupError('unleased continuation input changed during admission', { kind: 'UnsupportedRequest', publicReason: 'continuation-state-unavailable' });
    };
    const references = [...continuationLookupReferences(preparedRequest), ...(context.lookupReferences ?? [])];
    const modelGroup = scope === undefined ? undefined : scope.router.#admittedModelGroup(scope.handle);
    const reachable = (scope?.router ?? this).#reachableCredentials(modelGroup?.candidates ?? [root], scope?.credentialContext ?? context, modelGroup?.modelGroup);
    // A receipt pins dispatch to the deployment that served the stored
    // response, so that deployment's credential is the only one reachable.
    const servingReceipt = context.requiredServingReceipt;
    const reachableCredentials = servingReceipt === undefined ? reachable.count : 1;
    const signerRetried = scope === undefined && membersSpanContinuationDomains(root, this.#approval(root).members);
    const custodyHolder = supportsCompiledToolCustody(scope?.handle ?? root);
    const unleasedEligible = !reachable.requiresLease && (servingReceipt === undefined || (scope === undefined && servingReceipt.kind === undefined && lossPointReplay(root)))
      && unleasedToolResultsAdmissible(originalRequest, references, [], reachableCredentials, custodyHolder, signerRetried)
      && unleasedToolResultsAdmissible(preparedRequest, references, [], reachableCredentials, custodyHolder, signerRetried);
    await nativeWitness?.admit();
    const continuation = await this.#assertContinuation(root, preparedRequest, context, scope, unleasedEligible, compiledToolCustodyLossPoint(custody));
    const credentialPin = (context as CredentialContext)[REQUEST_CREDENTIALS]?.continuation;
    const unleasedToolCalls = continuation === 'unleased';
    if (namedFallbackPlan !== undefined) {
      context.signal?.throwIfAborted();
      // Recheck the boolean readiness port after awaited witness reads/hashes,
      // before any candidate's eager route factories receive a credential closure.
      for (const member of namedFallbackPlan.members) for (const binding of [member.primary, ...member.targets]) {
        if (!this.#dispatchable(context, root.tenantId, binding.deployment)) throw unsupportedRequestError('native fallback target became unavailable before dispatch');
        // The provider continues its own fallback chain under the key that began it, and the plan names none.
        if (this.#pooled(context, root.tenantId, binding.deployment)) throw unsupportedRequestError('native fallback cannot choose among the provider keys of a pooled deployment');
      }
      compiledAnthropicFallbackIntent(preparedRequest, namedFallbackPlan.association);
    }
    if (unleasedToolCalls || compiledToolCustodyLossPoint(custody)) {
      context.signal?.throwIfAborted();
      assertUnleasedRequest();
    }
    const maximum = root.group.routing.maxRequestNativeAttempts ?? root.group.totalNativeAttemptCeiling;
    return {
      // Engine-held state makes a follow-up: a serving receipt, a continuation lease, or tool custody restored from signed history.
      followUp: isFollowUpTurn(originalRequest, servingReceipt !== undefined || references.length > 0 || compiledToolCustodyRestored(custody)),
      unleasedToolCalls,
      partialToolCallHit: continuation === 'partial-hit',
      ...(unleasedToolCalls || compiledToolCustodyLossPoint(custody) ? { assertUnleasedRequest } : {}),
      admittedCapability: nativeRequestPreservationCapability(preparedRequest),
      namedFallbackPlan,
      nativeWitness,
      pinnedServing: this.#pinnedServing(root, context, scope) ?? (credentialPin === undefined ? undefined
        : this.#reachableGroups(root).find((candidate) => candidate.deploymentIds.includes(credentialPin.deploymentId))),
      budget: { maximum, used: 0, ...(scope === undefined ? {} : { parent: scope.budget }) },
    };
  }

  /**
   * The Groups a failure may move to, in rule order. Each is checked only as
   * the walk reaches it, after the ones before it failed. A spent budget ends
   * the walk before the next Group, so the last real failure surfaces.
   */
  *#fallbacks(
    current: CompiledPublicGroup,
    failure: CompiledFailureClass | undefined,
    pinned: boolean,
    budget: RequestAttemptBudget,
  ): Generator<CompiledPublicGroup, void, void> {
    if (pinned || failure === undefined) return;
    const rule = current.group.routing.fallbackRules.find((candidate) => candidate.failureClassId === failure);
    for (const groupId of rule?.fallbackGroupIds ?? []) {
      if (budgetExhausted(budget)) return;
      const fallback = this.#byId.get(groupId);
      if (fallback === undefined || !fallback.group.enabled) throw new CompiledGroupError(`fallback Group ${groupId} is unavailable`);
      yield fallback;
    }
  }

  /**
   * The fallback Groups the walk enters after `current` failed, each decided
   * as the walk reaches it. A Group this call can dispatch none of (excluded
   * or unready) is passed over. A Group it could dispatch to, but whose every
   * pooled key it has already signed with, is passed over at no attempt and
   * stands as failed the way `current` did: its own rule for that failure
   * names the Groups walked in its place. `visiting` holds it meanwhile, as it
   * holds a Group that was entered.
   */
  *#fallbackWalk(
    current: CompiledPublicGroup,
    failure: CompiledFailureClass | undefined,
    pinned: boolean,
    budget: RequestAttemptBudget,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    visiting: Set<string>,
  ): Generator<CompiledPublicGroup, void, void> {
    for (const fallback of this.#fallbacks(current, failure, pinned, budget)) {
      // Decided member by member, stopping at the first the call can use: a host is asked about no member past it.
      let reachable = false;
      let open = false;
      for (const member of this.#capableMembers(fallback, request)) {
        if (!this.#dispatchable(context, fallback.tenantId, member.binding.deployment)) continue;
        reachable = true;
        open = this.#keyLeft(context, fallback.tenantId, member.binding.deployment);
        if (open) break;
      }
      if (!reachable) continue;
      if (open) {
        yield fallback;
        continue;
      }
      if (visiting.has(fallback.group.groupId)) throw new CompiledGroupError('fallback cycle reached at execution');
      visiting.add(fallback.group.groupId);
      try {
        yield* this.#fallbackWalk(fallback, failure, pinned, budget, request, context, visiting);
      } finally {
        visiting.delete(fallback.group.groupId);
      }
    }
  }

  async #respond(
    group: CompiledPublicGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    custody?: CompiledToolCustodyTransaction,
    scope?: ModelGroupScope,
    deferNamedCommit = false,
  ): Promise<ModelInvocationResult> {
    const root = this.#admitted(group);
    // Complete pure request/projection admission before a route factory can
    // receive even a lazy credential closure.
    const preparedRequest = custody !== undefined
      ? this.#preparedCustodyRequest(root, custody)
      : scope?.preparedRequest ?? this.#preparedRequest(root, request);
    const { unleasedToolCalls, partialToolCallHit, assertUnleasedRequest, admittedCapability, pinnedServing, budget, namedFallbackPlan, nativeWitness, followUp } = await this.#admitExecution(root, preparedRequest, context, scope, request, custody);
    let actuallyUnleased = false;
    const visiting = new Set<string>();
    const cooling = new CoolingRefusals(this.#ports.now ?? Date.now);
    const run = async (current: CompiledPublicGroup): Promise<ModelInvocationResult> => {
      if (visiting.has(current.group.groupId)) throw new CompiledGroupError('fallback cycle reached at execution');
      visiting.add(current.group.groupId);
      try {
        assertPreservedFor(preparedRequest, current);
        let lastError: unknown;
        let lastFailure: CompiledFailureClass | undefined;
        if (budgetExhausted(budget)) throw new CompiledGroupError(`Group ${current.group.groupId} exceeded its request attempt ceiling`);
        const groupBudget: RequestAttemptBudget = { maximum: current.group.totalNativeAttemptCeiling, used: 0 };
        const namedSession = this.#nativeFallbackSession(root, current, context, scope, namedFallbackPlan, nativeWitness);
        let namedFinalizationStarted = false;
        try {
          const result = projectPublicTermination(root, current, await respond(
            this.#router(current, preparedRequest, context, budget, groupBudget, admittedCapability, 'execute', scope, namedFallbackPlan, namedSession, undefined, followUp),
            preparedRequest,
            this.#callOptions(root, current, budget, groupBudget, context, preparedRequest, scope, namedSession, unleasedToolCalls, () => { actuallyUnleased = true; }, custody, assertUnleasedRequest, partialToolCallHit, followUp ? 'create' : undefined),
          ));
          if (namedSession !== undefined) {
            namedSession.bindExecutionResult(result);
            if (deferNamedCommit) this.#namedResults.set(result, namedSession);
            else {
              // Local projection, audit vetoes and custody commits are terminal
              // work, even when a callback throws a provider-shaped error.
              namedFinalizationStarted = true;
              if (scope !== undefined) scope.committed = true;
              await namedSession.finalizeNativeResponse(result);
            }
          }
          if (actuallyUnleased) {
            this.#unleasedResults.add(result);
            if (!deferNamedCommit) this.#publishUnleasedToolCalls(result, context);
          }
          return result;
        } catch (error) {
          namedSession?.discard();
          if (namedFinalizationStarted || nativeWitness?.commitStarted === true) throw error;
          lastError = error;
          lastFailure = compiledFailure(error);
          cooling.note(error);
        }
        if (lastError === undefined) throw new CompiledGroupError(`Group ${current.group.groupId} exceeded its request attempt ceiling`);
        // The walk passes over a fallback Group this call can dispatch none of,
        // and one whose every key it has tried; the second hands on to its own
        // fallback. Where no Group is left to enter, the failure that started
        // the walk surfaces.
        for (const fallback of this.#fallbackWalk(current, lastFailure, pinnedServing !== undefined, budget, preparedRequest, context, visiting)) {
          try {
            return await run(fallback);
          } catch (error) {
            // Once the request has sent an attempt, a fallback Group refused because the request's keys are
            // cooling is passed: its refusal never stands in for a failure a provider gave. Its own fallback
            // was walked inside it.
            if (isCandidateLocalRefusal(error) || (budget.used > 0 && isKeyCoolingRefusal(error))) continue;
            lastError = error;
            // Downstream failures are reclassified. A refusal, invalid
            // provider response, fidelity rejection, or cancellation is
            // terminal and cannot be hidden by a sibling fallback.
            if (compiledFailure(error) !== lastFailure) throw error;
          }
        }
        throw lastError;
      } finally {
        // The compiler forbids cycles, but an acyclic fallback DAG may converge
        // after an earlier branch fails. Guard only the active path, not every
        // previously attempted Group.
        visiting.delete(current.group.groupId);
      }
    };
    try {
      return await run(pinnedServing ?? root);
    } catch (error) {
      // A request that sent nothing and found each Group it could try cooling is refused once, for all of them.
      throw budget.used > 0 ? error : cooling.surfaced(error, root.group.publicModelId, `Group ${root.group.groupId}`);
    }
  }

  async *streamProjected(target: CompiledPublicTarget, request: CanonicalResponseRequest, context: CompiledExecutionContext): AsyncGenerator<CompiledProjectedStreamEvent, void, void> {
    assertCanonicalRequestBounds(request);
    context = snapshotExecutionContext(context);
    if (target instanceof CompiledPublicModelGroup) {
      this.#assertPinServable(target, context, request);
      yield* this.#streamModelGroup(target, request, context);
      return;
    }
    target = await this.#servingTransport(target, request, context);
    this.#assertPinServable(target, context, request);
    if (storedTurnTooLarge(target, context)) throw new ResponseContinuationInputTooLargeError();
    yield* this.#streamProjectedGroup(target, request, context);
  }

  async *#streamProjectedGroup(
    group: CompiledPublicGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    scope?: ModelGroupScope,
  ): AsyncGenerator<CompiledProjectedStreamEvent, void, void> {
    const root = this.#admitted(group);
    if (request.stream === false) throw requestError('stream execution cannot admit stream: false');
    const custody = await this.#beginToolCustody(root, carryRequestAdmission(request, { ...request, stream: true }), context, scope);
    try {
      yield* this.#streamProjectedNative(root, custody?.request ?? request, this.#toolCustodyContext(root, context, custody), custody, scope);
    } finally { await custody?.release(); }
  }

  async *#streamProjectedNative(
    group: CompiledPublicGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    custody?: CompiledToolCustodyTransaction,
    scope?: ModelGroupScope,
  ): AsyncGenerator<CompiledProjectedStreamEvent, void, void> {
    const root = this.#admitted(group);
    // A ModelGroup offers the reservation to every candidate; only a
    // canonical-history candidate stores its turn, and the gateway persists any other.
    const requestedStorage = scope !== undefined && root.group.continuationPolicyId !== 'canonical-history'
      ? undefined
      : context.canonicalHistoryStorage;
    if (requestedStorage !== undefined && (
      (root.group.clientDialectId !== 'openai.responses' && context.hostStreamProjection === undefined)
      || root.group.continuationPolicyId !== 'canonical-history'
      || requestedStorage.ownerKey !== context.ownerKey
      || !Number.isSafeInteger(requestedStorage.ttlMs) || requestedStorage.ttlMs <= 0
      || !Number.isSafeInteger(requestedStorage.reservationExpiresAt) || requestedStorage.reservationExpiresAt <= requestedStorage.now()
    )) throw unsupportedRequestError('stored canonical streaming is outside the admitted continuation contract');
    // These reviewed contracts can attach unrepresentable signatures to text
    // parts. Other installed contracts retain their existing public streaming.
    const storage = singleWireOperation(root.group).replayContractId === 'google.generate-content.replay.v1'
      && singleWireOperation(root.group).responseContractId === 'google.generate-content.response.v1'
      && singleWireOperation(root.group).streamContractId === 'google.generate-content.stream.v1'
      ? requestedStorage : undefined;
    const bufferForCustody = storage !== undefined || custody !== undefined;
    // `streamResponse` forces this bit after routing. Do it before the
    // Group's behavior admission instead, otherwise an omitted `stream`
    // field could bypass a Group that intentionally removed streaming.
    if (request.stream === false) throw requestError('stream execution cannot admit stream: false');
    const preparedRequest = custody !== undefined
      ? this.#preparedCustodyRequest(root, custody)
      : scope?.preparedRequest ?? this.#preparedRequest(root, carryRequestAdmission(request, { ...request, stream: true }));
    // Buffered custody and stored streams project against a committed record.
    // A stateless Responses turn has none, so its frames drop the content
    // signatures Responses cannot carry as they leave, as a non-streamed
    // stateless turn does. Gemini does not need them back; a replayed call it
    // does need signed is refused or degraded when a later turn sends it.
    const withheldReplayState = !bufferForCustody && root.group.clientDialectId === 'openai.responses';
    const { unleasedToolCalls, partialToolCallHit, assertUnleasedRequest, admittedCapability, pinnedServing, budget, namedFallbackPlan, nativeWitness, followUp } = await this.#admitExecution(root, preparedRequest, context, scope, request, custody);
    let actuallyUnleased = false;
    let requestCommitted = false;
    let projection: TrustedStreamProjection | undefined;
    let projectionAttemptToken: string | undefined;
    let responseReport: FidelityDecision | undefined;
    const hostProjection = context.hostStreamProjection;
    const createProjection = (): TrustedStreamProjection => approvedStreamProjection(hostProjection !== undefined
      ? hostProjection()
      : this.#approval(root).projection.createStreamProjection({
        tenantId: root.tenantId,
        group: scope === undefined ? root.group : { ...root.group, publicModelId: scope.handle.publicModelId },
        responseProjectionReport: () => streamFidelityReport(responseReport),
        encryptedReasoningRequested: request.include?.includes('reasoning.encrypted_content') === true,
      }));
    // A failed pre-commit attempt can have emitted lifecycle-only events and
    // then fall back within the same Group. Core is the only layer that knows
    // the actual invocation boundary, so use its opaque token rather than
    // inferring one from public events.
    const attemptProjection = (attemptToken: string): TrustedStreamProjection => {
      if (!requestCommitted && projectionAttemptToken !== attemptToken) {
        projection = createProjection();
        projectionAttemptToken = attemptToken;
      }
      return projection ??= createProjection();
    };
    const visiting = new Set<string>();
    const cooling = new CoolingRefusals(this.#ports.now ?? Date.now);
    const run = async function* (this: CompiledGroupConfiguration, current: CompiledPublicGroup): AsyncGenerator<CompiledProjectedStreamEvent, void, void> {
      if (visiting.has(current.group.groupId)) throw new CompiledGroupError('fallback cycle reached at execution');
      visiting.add(current.group.groupId);
      try {
        assertPreservedFor(preparedRequest, current);
        // A retry or fallback is a new provider attempt, not a continuation of
        // a prior uncommitted projector session. This also covers a candidate-
        // less invocation terminal, which intentionally has no response.created
        // event from which a codec can infer an attempt boundary.
        if (!requestCommitted) projection = undefined;
        let lastError: unknown;
        let lastFailure: CompiledFailureClass | undefined;
        if (budgetExhausted(budget)) throw new CompiledGroupError(`Group ${current.group.groupId} exceeded its request attempt ceiling`);
        const groupBudget: RequestAttemptBudget = { maximum: current.group.totalNativeAttemptCeiling, used: 0 };
        const namedSession = this.#nativeFallbackSession(root, current, context, scope, namedFallbackPlan, nativeWitness);
        // An SDK host projector receives native replay state and owns its own public contract.
        const outputPolicy = hostProjection === undefined ? responseProjectionPolicy(root.group, current.group) : [];
        let admittedDecision: FidelityDecision | undefined;
        let outputCarrier: ResponseCarrier | undefined;
        let responseLosses: readonly FidelityDegradation[] = [];
        // Frames must be detached from the session and recursively immutable
        // before a packet can affect commitment or reach a gateway writer, so a
        // later mutable session frame cannot rewrite an accepted packet. A
        // host projection sees the native event, as its caller would, and its
        // values stay the host's own.
        const framesOf = (session: TrustedStreamProjection, event: ModelStreamEvent, publicView: ModelStreamEvent | undefined): readonly unknown[] => {
          if (hostProjection !== undefined) return Object.freeze([...session.project(event)]);
          return publicView === undefined ? [] : deepFreeze(structuredClone([...session.project(projectPublicTermination(root, current, publicView))]));
        };
        try {
          const projected: CompiledProjectedStreamEvent[] = [];
          const buffered: ModelStreamEvent[] = [];
          let bufferedBytes = 0;
          let selectedReceipt: CompiledServingReceipt | undefined;
          let namedTerminal: CompiledProjectedStreamEvent | undefined;
          const streamContext = {
            ...context,
            // Member-owned losses are known only after Core selects and
            // admits its effective request, before any provider frames arrive.
            onFidelityDecision: (decision: FidelityDecision) => {
              admittedDecision = decision;
              responseLosses = [];
              responseReport = undefined;
              context.onFidelityDecision?.(decision);
            },
            onResponseProjectionReport: (decision: FidelityDecision) => {
              admittedDecision = decision;
              responseReport = decision;
              context.onResponseProjectionReport?.(decision);
            },
            ...(!bufferForCustody && outputPolicy.length === 0 ? {} : { onServingReceipt: (receipt: CompiledServingReceipt) => {
              if (bufferForCustody) selectedReceipt = receipt;
              const serving = receipt.kind === 'provider-managed' ? undefined : this.#byId.get(receipt.serving.groupId);
              outputCarrier = serving === undefined || receipt.kind === 'provider-managed' ? undefined : servingResponseCarrier(serving, receipt.serving.deploymentId);
              context.onServingReceipt?.(receipt);
            } }),
          };
          const streamOptions = {
            ...this.#callOptions(root, current, budget, groupBudget, streamContext, preparedRequest, scope, namedSession, unleasedToolCalls, () => { actuallyUnleased = true; }, custody, assertUnleasedRequest, partialToolCallHit, followUp ? 'stream' : undefined),
            // Core picks the member after this option is set, so the attempt's own slice decides.
            classifyStreamFailure: (error: { readonly code: string }, route: { readonly deploymentId?: string }) => route.deploymentId !== undefined && memberSlice(current.group, route.deploymentId).providerDialectId === 'anthropic.messages' ? anthropicStreamFailure(error) : undefined,
            commitsPublicOutput: (event: ModelStreamEvent, state: { readonly continuationPersisted: boolean; readonly attemptToken: string }) => {
              // Core already latched this before calling us. Mirror the
              // irreversible state before projection can throw, otherwise the
              // compiled fallback layer could cross a persisted lease.
              const previouslyCommitted = requestCommitted;
              requestCommitted ||= state.continuationPersisted;
              if (namedSession !== undefined) {
                const wire = namedSession.projectEvent(event);
                const publicEvents = hostProjection === undefined
                  ? deepFreeze(structuredClone([...wire]))
                  : framesOf(attemptProjection(state.attemptToken), event, event);
                const terminal = event.event.type === 'response.completed' || event.event.type === 'response.incomplete' || event.event.type === 'response.failed';
                if (terminal) {
                  if (namedTerminal !== undefined) throw new CompiledGroupError('named native stream repeated its terminal response');
                  namedTerminal = Object.freeze({ event, publicEvents, committed: publicEvents.length > 0 || requestCommitted });
                  projected.push(Object.freeze({ event, publicEvents: [], committed: requestCommitted }));
                  return requestCommitted;
                }
                const committed = publicEvents.length > 0 || requestCommitted;
                projected.push(Object.freeze({ event, publicEvents, committed }));
                requestCommitted ||= committed;
                return committed;
              }
              if (bufferForCustody) {
                if (projectionAttemptToken !== state.attemptToken) {
                  if (previouslyCommitted) throw new CompiledGroupError('stored stream changed attempt after commitment');
                  buffered.length = 0;
                  bufferedBytes = 0;
                  projectionAttemptToken = state.attemptToken;
                }
                // The gateway supplied bounded capacity before dispatch. Keep the
                // approved projector untouched until native state is durable.
                projected.push(Object.freeze({ event, publicEvents: [], committed: state.continuationPersisted }));
                return state.continuationPersisted;
              }
              const session = attemptProjection(state.attemptToken);
              const withheld = withheldReplayState ? withoutOpaqueContentReplayStateEvent(event) : event;
              let publicEvents: readonly unknown[];
              try {
                const view = projectResponseEvent(event, outputPolicy, outputCarrier, admittedDecision?.policy);
                if (view.degradations.length > 0) {
                  if (admittedDecision === undefined) throw new CompiledGroupError('response projection has no admitted request decision');
                  responseReport = mergeResponseProjectionReport(admittedDecision, [...responseLosses, ...view.degradations]);
                  responseLosses = responseReport.degradations;
                  fidelityReportHeader(responseReport);
                  context.onResponseProjectionReport?.(responseReport);
                }
                const publicView = outputPolicy.length > 0 ? view.publicEvent : withheld;
                publicEvents = framesOf(session, event, publicView);
              } catch (error) {
                // Output/report failures are not provider failures and cannot start another generation.
                requestCommitted = true;
                throw error;
              }
              const committed = publicEvents.length > 0 || state.continuationPersisted;
              projected.push(Object.freeze({ event, publicEvents, committed }));
              requestCommitted ||= committed;
              return committed;
            },
          };
          for await (const event of streamResponse(this.#router(current, preparedRequest, context, budget, groupBudget, admittedCapability, 'execute', scope, namedFallbackPlan, namedSession, undefined, followUp), preparedRequest, streamOptions)) {
            const next = projected.shift();
            if (next === undefined || next.event !== event) {
              throw new CompiledGroupError('trusted stream projection lost canonical event alignment');
            }
            if (namedSession !== undefined && namedTerminal?.event === event) continue;
            if (!bufferForCustody) {
              yield next;
            } else {
              bufferedBytes += new TextEncoder().encode(JSON.stringify(event)).byteLength;
              if (bufferedBytes > MAX_BUFFERED_STREAM_BYTES) {
                requestCommitted = true;
                throw unsupportedRequestError('stored canonical stream exceeds its bounded event capacity');
              }
              buffered.push(deepFreeze(structuredClone(event)));
            }
          }
          if (projected.length !== 0) throw new CompiledGroupError('trusted stream projection retained unyielded events');
          if (namedSession !== undefined) {
            if (namedTerminal === undefined) throw new CompiledGroupError('named native stream has no terminal packet');
            context.signal?.throwIfAborted();
            // Exact wire frames are already validated/serialized. Only actual
            // provider exhaustion and successful terminal readiness permit put.
            requestCommitted = true;
            await namedSession.commitStream(namedTerminal.event);
            context.signal?.throwIfAborted();
            yield Object.freeze({ ...namedTerminal, committed: true });
          }
          if (custody !== undefined) {
            requestCommitted = true;
            context.signal?.throwIfAborted();
            const completed = buffered.flatMap((packet) => packet.event.type === 'response.completed' || packet.event.type === 'response.incomplete' ? [packet.event.response] : []);
            if (completed.length !== 1 || selectedReceipt === undefined) throw unsupportedRequestError('tool custody stream has no publishable completed response');
            const finalized = await custody.finalize({ result: { responses: [completed[0]!], coordinates: [] }, servingReceipt: selectedReceipt });
            context.signal?.throwIfAborted();
            const publicView = finalized.publicTurn === undefined ? buffered : projectPublicToolStream(buffered, finalized);
            projection = createProjection();
            const packets = publicView.map((event, index) => Object.freeze({
              event: buffered[index]!,
              publicEvents: framesOf(projection!, buffered[index]!, event),
              committed: true,
            }));
            for (const packet of packets) {
              context.signal?.throwIfAborted();
              yield packet;
            }
          }
          if (storage !== undefined) {
            // Persistence and post-persistence projection are terminal work:
            // neither may re-enter provider fallback even before public bytes.
            requestCommitted = true;
            context.signal?.throwIfAborted();
            const completed = buffered.flatMap((packet) => packet.event.type === 'response.completed' || packet.event.type === 'response.incomplete' ? [packet.event.response] : []);
            if (completed.length !== 1 || selectedReceipt === undefined || selectedReceipt.kind === 'provider-managed' || storage.now() >= storage.reservationExpiresAt) {
              throw unsupportedRequestError('stored canonical stream has no publishable completed response');
            }
            const response = completed[0]!;
            const input: readonly InputItem[] = typeof preparedRequest.input === 'string'
              ? [{ type: 'message', role: 'user', content: preparedRequest.input }]
              : Array.isArray(preparedRequest.input) ? preparedRequest.input : [];
            const createdAt = storage.now();
            const record: StoredResponseContinuation = {
              schemaVersion: 1, responseId: response.id, ownerKey: context.ownerKey,
              publicModelGroup: scope?.handle.modelGroupId ?? root.group.groupId, originDeploymentId: selectedReceipt.serving.deploymentId,
              history: [...input, ...response.output], createdAt, expiresAt: createdAt + storage.ttlMs,
              compiledCanonicalHistory: {
                tenantId: root.tenantId, configurationRevision: root.configurationRevision,
                configurationContentDigest: selectedReceipt.authority.configurationContentDigest, groupId: root.group.groupId,
                servingGroupId: selectedReceipt.serving.groupId, deploymentId: selectedReceipt.serving.deploymentId,
                continuationDomainId: singleWireOperation(root.group).continuationDomainId, continuationPolicyId: 'canonical-history',
                ...(scope === undefined ? {} : { modelGroupId: scope.handle.modelGroupId }),
              },
            };
            await storage.reservation.commit(record);
            context.signal?.throwIfAborted();
            const publicView = projectStoredCanonicalStream(buffered, record);
            projection = createProjection();
            const packets = publicView.map((event, index) => Object.freeze({
              event: buffered[index]!,
              publicEvents: framesOf(projection!, buffered[index]!, event),
              committed: true,
              canonicalHistoryPersisted: true as const,
            }));
            for (const packet of packets) {
              context.signal?.throwIfAborted();
              yield packet;
            }
          }
          return;
        } catch (error) {
          namedSession?.discard();
          // Core already treats post-commit errors as terminal; retain this
          // explicit boundary because projection visibility, not a native
          // chunk, defines the public fallback point.
          if (requestCommitted) throw error;
          lastError = error;
          lastFailure = compiledFailure(error);
          cooling.note(error);
        }
        if (lastError === undefined) throw new CompiledGroupError(`Group ${current.group.groupId} exceeded its request attempt ceiling`);
        for (const fallback of this.#fallbackWalk(current, lastFailure, pinnedServing !== undefined, budget, preparedRequest, context, visiting)) {
          try {
            yield* run.call(this, fallback);
            return;
          } catch (error) {
            if (requestCommitted) throw error;
            if (isCandidateLocalRefusal(error) || (budget.used > 0 && isKeyCoolingRefusal(error))) continue;
            lastError = error;
            if (compiledFailure(error) !== lastFailure) throw error;
          }
        }
        throw lastError;
      } finally {
        visiting.delete(current.group.groupId);
      }
    };
    try {
      yield* run.call(this, pinnedServing ?? root);
      if (actuallyUnleased) {
        context.signal?.throwIfAborted();
        this.#notifyUnleasedToolCallsServed(context);
      }
    } catch (error) {
      throw budget.used > 0 ? error : cooling.surfaced(error, root.group.publicModelId, `Group ${root.group.groupId}`);
    } finally {
      if (scope !== undefined) scope.committed = requestCommitted;
    }
  }

  async *stream(target: CompiledPublicTarget, request: CanonicalResponseRequest, context: CompiledExecutionContext): AsyncGenerator<ModelStreamEvent, void, void> {
    for await (const projected of this.streamProjected(target, request, context)) yield projected.event;
  }

  #pinnedServing(root: CompiledPublicGroup, context: CompiledExecutionContext, scope: ModelGroupScope | undefined): CompiledPublicGroup | undefined {
    const receipt = context.requiredServingReceipt;
    if (receipt === undefined) return undefined;
    if (scope === undefined) return this.#validateServingReceipt(root, receipt);
    const pinned = scope.router.#validateModelGroupReceipt(scope.handle, receipt);
    if (pinned.candidate !== root) throw new CompiledGroupError('compiled native continuation receipt is outside the addressed authority', { kind: 'NotFound' });
    return pinned.serving;
  }
}

export class CompiledGroupEngine {
  readonly #options: CompileCompiledGroupsOptions;
  readonly #ports: CompiledEnginePorts;
  readonly #admittedPlan: AdmittedCompiledGroupPlan | undefined;
  readonly #foreign: CompiledForeignMembers | undefined;
  #configuration: CompiledGroupConfiguration;

  constructor(input: unknown, options: CompileCompiledGroupsOptions, ports: CompiledEnginePorts, foreign?: CompiledForeignMembers) {
    this.#admittedPlan = matchingAdmittedPlan(input, options);
    this.#options = snapshotCompileOptions(options);
    this.#ports = snapshotPorts(ports);
    this.#foreign = foreign === undefined ? undefined : Object.freeze({
      ...(foreign.owner === undefined ? {} : { owner: foreign.owner }),
      routers: deepFreeze(structuredClone(foreign.routers)),
    });
    this.#configuration = this.#admittedPlan === undefined
      ? CompiledGroupConfiguration.compile(input, this.#options, this.#ports, this.#foreign)
      : CompiledGroupConfiguration.fromAdmittedPlan(this.#admittedPlan, this.#ports, this.#foreign);
    ENGINE_CONFIGURATIONS.set(this, () => this.#configuration);
  }

  replace(input: unknown): void {
    const next = this.#admittedPlan !== undefined && input === this.#admittedPlan.input
      ? CompiledGroupConfiguration.fromAdmittedPlan(this.#admittedPlan, this.#ports, this.#foreign)
      : CompiledGroupConfiguration.compile(input, this.#options, this.#ports, this.#foreign);
    this.#configuration = next;
  }

  resolve(address: CompiledPublicAddress, request?: CanonicalResponseRequest, scope?: CompiledDiscoveryContext): CompiledPublicTarget {
    return this.#configuration.resolve(address, request, scope);
  }

  inspectToolRequest(address: CompiledPublicAddress, request: CanonicalResponseRequest, scope: CompiledDiscoveryContext) {
    return this.#configuration.inspectToolRequest(address, request, scope);
  }

  admittingDeploymentIds(address: CompiledPublicAddress, request: CanonicalResponseRequest, scope?: CompiledDiscoveryContext): readonly string[] {
    return this.#configuration.admittingDeploymentIds(address, request, scope);
  }

  modelGroups(scope?: CompiledDiscoveryContext): readonly CompiledModelGroupInventory[] {
    return this.#configuration.modelGroups(scope);
  }

  unavailableRouter(address: Parameters<typeof addressKey>[0]): string | undefined { return this.#configuration.unavailableRouter(address); }

  unplacedForeignMembers(): readonly CompiledUnplacedForeignMembers[] { return this.#configuration.unplacedForeignMembers(); }

  inspectModelGroup(input: ModelGroupReadinessInput): ModelGroupReadiness {
    return this.#configuration.inspectModelGroup(input);
  }

  listed(): readonly CompiledPublicGroup[] {
    return this.#configuration.listed();
  }

  routes(): CompiledRoutes {
    return this.#configuration.routes();
  }

  all(scope?: CompiledDiscoveryContext): readonly CompiledGroupInventory[] {
    return this.#configuration.all(scope);
  }

  deploymentProfiles(scope?: CompiledDiscoveryContext): readonly CompiledDeploymentProfile[] {
    return this.#configuration.deploymentProfiles(scope);
  }

  readyDeploymentIds(credentialScope?: string): readonly string[] {
    return this.#configuration.readyDeploymentIds(credentialScope);
  }

  configurationIdentity(): CompiledConfigurationIdentity {
    return this.#configuration.configurationIdentity();
  }

  respond(address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<ModelInvocationResult> {
    return callerErrors(this.#configuration.respond(this.resolve(address), request, context));
  }

  respondProjected(address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<CompiledProjectedResponse> {
    return callerErrors(this.#configuration.respondProjected(this.resolve(address), request, context));
  }

  countTokens(address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<CompiledInputTokenCount> {
    return callerErrors(this.#configuration.countTokens(this.resolve(address), request, context));
  }

  submitBatch(address: CompiledPublicAddress, submission: CompiledBatchSubmission, context?: CompiledBatchContext): Promise<CompiledBatchJob> {
    return this.#configuration.submitBatch(address, submission, context);
  }

  reopenBatch(locator: CompiledBatchLocator, context?: CompiledBatchContext): Promise<NativeBatchLifecycle> {
    return this.#configuration.reopenBatch(locator, context);
  }

  providerFileAccount(context?: CompiledBatchContext): Promise<CompiledProviderFileAccount> {
    return this.#configuration.providerFileAccount(context);
  }

  stream(address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext): AsyncGenerator<ModelStreamEvent, void, void> {
    return callerStreamErrors(this.#configuration.stream(this.resolve(address), request, context));
  }

  streamProjected(address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext): AsyncGenerator<CompiledProjectedStreamEvent, void, void> {
    return callerStreamErrors(this.#configuration.streamProjected(this.resolve(address), request, context));
  }
}

export function isCompiledGroupError(error: unknown): error is CompiledGroupError {
  return error instanceof CompiledGroupError;
}
