// Public surface for @tokedex/engine.
//
// The engine is the shared router: it resolves a public model group, ranks and
// filters deployments through a named routing policy, executes through the
// canonical item IR, and encodes the public wire. The self-host gateway, the
// managed Cloudflare Worker and the SDK's Router serve compiled authority
// through serving/'s serveCompiled; the Router also holds each call to
// execution/*'s single-response checks.
//
// Portability contract (checked by ./boundary.test.ts): this package imports
// only @tokedex/core, @tokedex/codecs, the provider packages, and itself.
// No HTTP framework, no `node:` modules, no authentication, no persistence
// implementations. State reaches the engine through port interfaces.

export * from './contracts/errors.js';
export { providerAllowed, type ProviderConfinementLayer } from './contracts/provider-confinement.js';
export {
  PROVIDER_ORDER_HEADER,
  PROVIDER_PIN_HEADER,
  REQUEST_PROVIDER_SOURCE,
  ProviderPinError,
  formatProviderOrder,
  formatProviderPin,
  intersectProviderPins,
  isProviderId,
  orderByProviders,
  providerOrder,
  providerOrderFromHeader,
  providerPin,
  providerPinFromHeader,
  refuseUnknownProviders,
  requestProviderLayer,
  requestProviderPin,
  sameProviderOrder,
  withoutRequestProviderLayer,
  type ProviderIdListHeader,
} from './groups/provider-pin.js';
export * from './contracts/public-errors.js';
export * from './serving/public-error-mapping.js';
export * from './contracts/provider-kinds.js';
export * from './credentials/health/index.js';
export * from './execution/index.js';
export * from './continuation/index.js';
export * from './files/provider-file-account.js';
export * from './files/provider-file-uris.js';
export * from './serving/index.js';
export {
  CompiledAdapterBinding,
  approvedCompiledRequestGuard,
  assertInstalledOperationTuple,
  compileCatalogueAdapterBindings,
  createCompiledRoute,
  type CompiledBindingIdentity,
  type CompiledConfigurationValidator,
  type CompiledAuthenticationResolver,
  type CompiledCredentialCandidate,
  type CompiledCredentialCandidates,
  type CompiledKeyStrategy,
  type CompiledSlotResolver,
  resolveCompiledEndpoint,
  type CompiledProviderFactoryInput,
  type CompiledRouteOptions,
  type TrustedAdapterImplementation,
  type TrustedAdapterRegistry,
  type TrustedBindingBehaviorRegistry,
} from './bindings/compiled-bindings.js';
export { CompiledBindingError } from './bindings/binding-error.js';
export {
  CompiledGroupConfiguration,
  CompiledGroupEngine,
} from './compiled-group-engine.js';
export { NativeFallbackCustodyCeilingError, NativeWitnessCapacityError } from './fallback/native-fallback-witness.js';
export type { CompiledServingSelection } from './contracts/serving-selection.js';
export type { TrustedModelMetadata } from '@tokedex/provider-configuration';
export { isCompiledGroupError } from './groups/compiled-group-errors.js';
export {
  admitCompiledGroups,
  type CompileCompiledGroupsOptions,
  type AdmittedCompiledGroupPlan,
} from './loading/group-loading.js';
export {
  modelGroupProviderLayers,
} from './groups/model-group-scope.js';
export {
  compiledDiscoveryRows,
  compiledModelDetail,
  compiledModelRouting,
  type CompiledModelProvider,
  type CompiledModelRouting,
  compiledGoogleModels,
  type CompiledGoogleModel,
  autoCompactTokenLimit,
} from './admission/client-profiles.js';
export {
  compiledRequestBehaviorBindings,
  compiledRequestDecisionRelevant,
  compiledGroupDefaultEffortRequest,
  admittedFidelityPolicy,
  TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID,
} from './admission/behaviour-admission.js';
export {
  CompiledPublicGroup,
  CompiledPublicModelGroup,
  compiledModelGroupCandidates,
  type CompiledConfigurationIdentity,
  type CompiledInputTokenCount,
  type CompiledPublicTarget,
} from './groups/approved-groups.js';
export type {
  CompiledDeploymentProfile,
  CompiledGroupInventory,
  CompiledModelGroupInventory,
  CompiledForeignMembers,
  CompiledForeignMemberStatus,
  CompiledUnplacedForeignMembers,
  CompiledClientProfile,
  ModelGroupReadiness,
  ModelGroupReadinessInput,
} from './host/inventory-types.js';
export type {
  TrustedProjectionImplementation,
  TrustedPreparedRequest,
  TrustedStreamProjection,
  TrustedProjectionRegistry,
  TrustedRoutingStrategyRegistry,
  TrustedModelGroupStrategyRegistry,
  TrustedBehaviorRegistry,
  CompiledEnginePorts,
  CompiledDocumentLimits,
} from './host/engine-ports.js';
export type {
  CompiledProjectedStreamEvent,
  CompiledPublicAddress,
  CompiledProjectedResponse,
  CompiledExposureScope,
  CompiledExecutionContext,
  CompiledDiscoveryContext,
  CompiledBatchDispatch,
  CompiledBatchContext,
} from './host/execution-context.js';
export type { CompiledFailureClass, ModelGroupFailureClass } from './contracts/failure-classes.js';
export type {
  CompiledServingKey,
  CompiledDeploymentServingReceipt,
  CompiledProviderManagedServingReceipt,
  CompiledServingReceipt,
  CompiledModelGroupAdmission,
} from './contracts/receipts.js';
export { receiptMember } from './contracts/receipts.js';
export type { CompiledGroupMember } from './groups/approved-groups.js';
export {
  CompiledTargetPermissionError,
  CompiledProviderExcludedError,
  CompiledProviderConfinementError,
  CompiledProviderNotServedError,
  type CompiledProviderNotServedReason,
  COMPILED_GROUP_PUBLIC_REASONS,
  CompiledFidelityRefusal,
  CompiledGroupError,
  CompiledInputModalityRefusal,
  type CompiledGroupErrorKind,
  type CompiledGroupPublicReason,
  type CompiledGroupPublicTool,
  type CompiledInputModalityReason,
} from './groups/compiled-group-errors.js';
export { MAX_NATIVE_CALLS_PER_REQUEST } from './contracts/attempt-budget.js';
export {
  followUpRetryDecision,
  followUpRetryFailure,
  isFollowUpTurn,
  type FollowUpFailureClass,
  type FollowUpRetryDecision,
  type FollowUpRetryFailure,
  type FollowUpRetryInput,
  type FollowUpRetryPolicy,
  type FollowUpTurnRequest,
} from './routing/follow-up-retry.js';
export * from './serving/compiled-public-reasons.js';
export * from './admission/document-input.js';
export * from './affinity/compiled-tool-custody.js';
export * from './discovery/compiled-router-metadata.js';
export { strategyDecisionEvidence, evaluateModelGroupSelection } from './groups/strategy-tree.js';
export {
  FIDELITY_HEADER_REFUSAL,
  FIDELITY_POLICY_ECHO_HEADER,
  FIDELITY_POLICY_HEADER,
  FIDELITY_REPORT_HEADER,
  FidelityPolicyHeaderError,
  REQUEST_REPRESENTATION_REFUSAL,
  RESPONSE_REPRESENTATION_REFUSAL,
  fidelityPolicyFromHeader,
  requestRepresentationRefusal,
  fidelityReportHeader,
  fidelityReportWarranted,
  strictFidelityPolicyFromHeader,
} from './admission/fidelity.js';
export { DEFAULT_CONTINUATION_TTL_MS, createEngine } from './engine.js';
export type { CompiledEngine, CompiledEngineOptions } from './engine.js';
export type { CompiledBatchCapability, CompiledBatchJob, CompiledBatchLocator, CompiledBatchOptions, CompiledBatchSubmission } from './batch/native-batch.js';
export type { NativeBatchDiagnostic, NativeBatchItem, NativeBatchLifecycle, NativeBatchOperation, NativeBatchResults } from './batch/native-batch-wire.js';
export {
  NativeBatchCancellationUnavailable,
  NativeBatchInputError,
  NativeBatchProviderError,
  NativeBatchResultsUnavailable,
  NativeBatchTransportError,
} from './batch/native-batch-wire.js';
export * from './bindings/environment.js';
export * from './bindings/provider-descriptors.js';

export * from './batch/batch-receipt.js';
export * from './batch/batch-jobs.js';
export { parseBatchJson, stringifyBatchJson } from './batch/batch-json.js';
