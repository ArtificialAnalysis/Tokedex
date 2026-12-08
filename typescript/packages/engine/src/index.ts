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

export * from './errors.js';
export { providerAllowed, type ProviderConfinementLayer } from './provider-confinement.js';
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
} from './provider-pin.js';
export * from './public-errors.js';
export * from './public-error-mapping.js';
export * from './config/provider-kinds.js';
export * from './router/index.js';
export * from './execution/index.js';
export * from './continuation/index.js';
export * from './files/provider-file-account.js';
export * from './files/provider-file-uris.js';
export * from './serving/index.js';
export {
  CompiledAdapterBinding,
  CompiledBindingError,
  approvedCompiledRequestGuard,
  assertInstalledOperationTuple,
  compileCatalogueAdapterBindings,
  createCompiledRoute,
  type CompiledBindingIdentity,
  type CompiledConfigurationValidator,
  type CompiledAuthenticationResolver,
  type CompiledCredentialCandidate,
  type CompiledCredentialCandidates,
  type CompiledServingKey,
  type CompiledKeyStrategy,
  type CompiledSlotResolver,
  resolveCompiledEndpoint,
  type CompiledProviderFactoryInput,
  type CompiledRouteOptions,
  type TrustedAdapterImplementation,
  type TrustedAdapterRegistry,
  type TrustedBindingBehaviorRegistry,
} from './catalogue/compiled-bindings.js';
export {
  NativeFallbackCustodyCeilingError, NativeWitnessCapacityError,
  compiledDiscoveryRows, compiledModelDetail, compiledModelRouting, type CompiledModelProvider, type CompiledModelRouting, compiledGoogleModels, type CompiledGoogleModel, autoCompactTokenLimit, CompiledTargetPermissionError, CompiledProviderExcludedError, CompiledProviderConfinementError, CompiledProviderNotServedError, type CompiledProviderNotServedReason, type CompiledDeploymentProfile, CompiledPublicGroup, CompiledPublicModelGroup,
  compiledModelGroupCandidates, modelGroupProviderLayers, COMPILED_GROUP_PUBLIC_REASONS, CompiledFidelityRefusal, CompiledGroupError,
  admitCompiledGroups, CompiledInputModalityRefusal, compiledRequestBehaviorBindings,
  compiledRequestDecisionRelevant, compiledGroupDefaultEffortRequest, admittedFidelityPolicy, TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID,
  CompiledGroupConfiguration, CompiledGroupEngine, isCompiledGroupError,
  type TrustedProjectionImplementation, type TrustedPreparedRequest, type TrustedStreamProjection,
  type CompiledProjectedStreamEvent, type TrustedProjectionRegistry, type TrustedRoutingStrategyRegistry,
  type TrustedModelGroupStrategyRegistry, type TrustedModelMetadata, type TrustedBehaviorRegistry,
  type CompiledPublicAddress, type CompiledFailureClass, type ModelGroupFailureClass,
  type CompiledEnginePorts, type CompiledDocumentLimits, type CompiledProjectedResponse,
  type CompiledExposureScope, type CompiledExecutionContext, type CompiledDiscoveryContext, type CompiledBatchDispatch,
  type CompiledBatchContext, type CompiledServingSelection, type CompiledDeploymentServingReceipt,
  type CompiledProviderManagedServingReceipt, type CompiledServingReceipt, type CompiledModelGroupAdmission,
  type CompiledGroupMember, type CompiledGroupInventory, type CompiledModelGroupInventory, type CompiledForeignMembers, type CompiledForeignMemberStatus, type CompiledUnplacedForeignMembers, type CompiledClientProfile,
  type ModelGroupReadiness, type ModelGroupReadinessInput,
  type CompiledConfigurationIdentity, type CompiledInputTokenCount, type CompiledPublicTarget,
  type CompiledGroupErrorKind, type CompiledGroupPublicReason, type CompiledGroupPublicTool,
  type CompileCompiledGroupsOptions, type AdmittedCompiledGroupPlan, type CompiledInputModalityReason,
} from './catalogue/compiled-groups.js';
export {
  MAX_NATIVE_CALLS_PER_REQUEST,
  followUpRetryDecision,
  followUpRetryFailure,
  isFollowUpTurn,
  type FollowUpFailureClass,
  type FollowUpRetryDecision,
  type FollowUpRetryFailure,
  type FollowUpRetryInput,
  type FollowUpRetryPolicy,
  type FollowUpTurnRequest,
} from './catalogue/follow-up-retry.js';
export * from './catalogue/compiled-public-reasons.js';
export * from './catalogue/document-input.js';
export * from './catalogue/compiled-tool-custody.js';
export * from './catalogue/compiled-router-metadata.js';
export { strategyDecisionEvidence, evaluateModelGroupSelection } from './catalogue/strategy-tree.js';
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
} from './dialects/fidelity.js';
export { DEFAULT_CONTINUATION_TTL_MS, createEngine } from './engine.js';
export type { CompiledEngine, CompiledEngineOptions } from './engine.js';
export type { CompiledBatchCapability, CompiledBatchJob, CompiledBatchLocator, CompiledBatchOptions, CompiledBatchSubmission } from './serving/native-batch.js';
export type { NativeBatchDiagnostic, NativeBatchItem, NativeBatchLifecycle, NativeBatchOperation, NativeBatchResults } from './serving/native-batch-wire.js';
export {
  NativeBatchCancellationUnavailable,
  NativeBatchInputError,
  NativeBatchProviderError,
  NativeBatchResultsUnavailable,
  NativeBatchTransportError,
} from './serving/native-batch-wire.js';
export * from './resolve/environment.js';
export * from './resolve/provider-descriptors.js';

export * from './serving/batch-receipt.js';
export * from './serving/batch-jobs.js';
export { parseBatchJson, stringifyBatchJson } from './serving/batch-json.js';
