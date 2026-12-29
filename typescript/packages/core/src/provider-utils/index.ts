// Public surface for `@tokedex/core/provider-utils`.
//
// Stable utilities for plugin authors writing Tokedex providers or
// out-of-tree streaming integrations. The main `@tokedex/core` export
// deliberately does NOT include these — opting in via this subpath keeps
// the default surface minimal for end users.
//
// A breaking change to a
// name here is called out in release notes. `@tokedex/core/ir` makes no such promise
// for the router's own helpers, so a helper reaches provider authors by being listed
// here. provider-utils/index.test.ts pins the list.

export type { ProviderCapability, MethodBearingCapability, CapabilityRequirements } from './capabilities.js';

export { newAccumulatingToolCall, materializeToolCall } from './chunk-extractor.js';
export type { ChunkExtractor, AccumulatingToolCall } from './chunk-extractor.js';

export { newStreamAccumulator, snapshotToChatResponse } from './stream-accumulator.js';
export type { StreamAccumulator, AccumulatedState } from './stream-accumulator.js';

export { parseProviderJsonResponse, readNotFoundBody, readBoundedResponseBody, readBoundedResponseText } from './response-json.js';
export type { BoundedResponseBody, BoundedResponseTextOptions } from './response-json.js';

export { networkErrorSubkind, throwIfRequestEnded } from './network-error.js';

export { isRetainedRedirect } from './http-status.js';

export { parseRetryAfterMilliseconds, parseRetryAfterMs } from './retry-after.js';

export { snapshotHeaders } from './static-headers.js';
export type { StaticHeaders } from './static-headers.js';

export { promptCacheAffinity } from './prompt-cache.js';

export { assertFinalProviderRequestUrl, requestAuthorization, staticRequestAuthorizer } from './request-authorization.js';
export type { FinalProviderRequest, RequestAuthorizationContext, RequestAuthorizer, RequestAuthorization, StaticAuthProfile } from './request-authorization.js';
export { createRequestAuthorizerRegistry } from './request-authorizers.js';
export { createWorkloadIdentityMinter, parseWorkloadIdentityPrincipal, publicAwsRegion, workloadIdentityPrincipalSet, workloadIdentityRefusal, workloadIdentityUse } from './workload-identity.js';
export type { AnthropicWorkloadIdentityProfile, AwsWorkloadIdentityProfile, EntraWorkloadIdentityProfile, GoogleWorkloadIdentityProfile, IdentitySources, OpenAiWorkloadIdentityProfile, ParsedWorkloadIdentityPrincipal, WorkloadIdentityExchange, WorkloadIdentityMinter, WorkloadIdentityMinterOptions, WorkloadIdentityPrincipal, WorkloadIdentityProfile, WorkloadIdentityProfileBase, WorkloadIdentityUse } from './workload-identity.js';
export { AMBIENT_AWS_CREDENTIAL_NAMES, authorizationReady, companionReferences } from './aws-sigv4-auth.js';
export { AwsEventStreamDecoder, AwsEventStreamError, awsEventStreamString, decodeAwsEventStream } from './aws-event-stream.js';
export type { AwsEventStreamHeaderValue, AwsEventStreamMessage } from './aws-event-stream.js';
export type { AuthProfile, AuthProfileKind, AwsSigV4AuthProfile, CredentialCandidate, CredentialScope, OAuth2JwtBearerAuthProfile, RequestAuthorizerRegistry, RequestAuthorizerRegistryOptions, SnowflakeKeyPairJwtAuthProfile } from './request-authorizers.js';
export { nativeRequestUrl } from './native-transport.js';
export type { MessagesEnvelope, NativeTransport } from './native-transport.js';

export {
  DEFAULT_MAX_DOCUMENT_BYTES,
  DEFAULT_MAX_DOCUMENTS,
  DEFAULT_MAX_TOTAL_DOCUMENT_BYTES,
  readableDocument,
  prepareDocumentParts,
  prepareImageUrlParts,
  withFetchedDocumentPlaceholders,
} from './document-input.js';
export type { PrepareDocumentPartsOptions, PrepareImageUrlPartsOptions } from './document-input.js';
export { publicDocumentFetch } from './document-fetch.js';
export type { PublicDocumentFetchOptions } from './document-fetch.js';
export { DocumentInputError, documentInputPublicMessage } from '../errors.js';
export type { DocumentInputErrorData, DocumentInputReason, DocumentRequestLimit } from '../errors.js';

// The IR helpers a canonical-lane provider calls.
export {
  analyzeFunctionInputSchemas,
  analyzeReasoningEffort,
  applyProviderDegradations,
  assertSupported,
  evaluateProviderConstraints,
  evaluateProviderDegradations,
  fidelityDecision,
  fidelityReport,
  losslessTransform,
  mergeFidelityReports,
  unsupported,
  validateProviderDegradations,
  validateProviderProfile,
} from '../ir/fidelity.js';
export type { FunctionInputSchemaTarget } from '../ir/fidelity.js';
export { canonicalResponseFault, encodingProviderRequest } from '../ir/errors.js';
export type { CanonicalResponseFault } from '../ir/errors.js';
export { createCanonicalIdGenerator } from '../ir/ids.js';
export type { CanonicalIdGenerator, CanonicalIdKind } from '../ir/ids.js';
export { providerEgressContext } from '../ir/provider-context.js';
export { normalizeProviderUsage, ProviderUsageAccumulator } from '../ir/usage.js';
export type { RawProviderUsageSnapshot } from '../ir/usage.js';

// The canonical types those helpers and the lane's methods take, so that a provider
// depending only on `@tokedex/core` can name them. These are the types the SDK's `ir`
// namespace already carries, so they add nothing new to what is promised.
export type * from '../ir/content.js';
export type * from '../ir/continuation-types.js';
export type * from '../ir/fidelity-types.js';
export type * from '../ir/ingress.js';
export type * from '../ir/items.js';
export type * from '../ir/provider-contract.js';
export type * from '../ir/replay-state.js';
export type * from '../ir/request.js';
export type * from '../ir/response.js';
export type * from '../ir/stored-response.js';
export type * from '../ir/stream-events.js';
export type * from '../ir/tools.js';
export type * from '../ir/values.js';
export { notFoundTarget } from '../not-found.js';
