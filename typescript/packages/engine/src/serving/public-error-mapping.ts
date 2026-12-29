import { isSchemaFailureError } from '@tokedex/codecs/anthropic';
import { documentInputPublicMessage, extractRouterErrorData, type RouterErrorData } from '@tokedex/core';
import { FidelityError, RequestBoundsError } from '@tokedex/core/ir';
import { CompiledBindingError } from '../bindings/binding-error.js';
import { earlierWalkFailure } from '../admission/candidate-refusals.js';
import { CompiledGroupError, CompiledInputModalityRefusal, CompiledModelUnavailableError, CompiledProviderExcludedError, CompiledProviderNotServedError, CompiledTargetPermissionError } from '../groups/compiled-group-errors.js';
import { CompiledRouterMetadataError } from '../discovery/compiled-router-metadata.js';
import { compiledGroupPublicMessage, compiledInputModalityMessage, compiledRequestRefusalMessage, CONTINUATION_STATE_TOO_LARGE_REFUSAL, PUBLIC_TOOL_TURN_TOO_LARGE_REFUSAL, STORED_RESPONSE_TOO_LARGE_REFUSAL, STORED_TURN_TOO_LARGE_REFUSAL } from './compiled-public-reasons.js';
import { NativeFallbackCustodyCeilingError } from '../fallback/native-fallback-witness.js';
import { ContinuationLeaseBoundsError } from '../continuation/request-store.js';
import {
  PublicToolTurnTooLargeError,
  ResponseContinuationBoundsError,
  ResponseContinuationCapacityError,
  ResponseContinuationInputTooLargeError,
  ResponseContinuationKeyError,
  ResponseContinuationStoreUnavailableError,
} from '../continuation/response-store-limits.js';
import { PROVIDER_PIN_HEADER, ProviderPinError } from '../groups/provider-pin.js';
import { FIDELITY_POLICY_ECHO_HEADER, FIDELITY_REPORT_HEADER, FidelityPolicyHeaderError, fidelityReportHeader, fidelityReportWarranted, RESPONSE_REPRESENTATION_REFUSAL } from '../admission/fidelity.js';
import { GatewayError, isProviderAccountRefusal, isUnsupportedRequest, providerRequestRejection, refusedRequestFields, representativeFailureAttempt } from '../contracts/errors.js';
import { PUBLIC_ERRORS, PublicError, type PublicErrorCode } from '../contracts/public-errors.js';
import type { CompiledServingRefusal } from './session.js';

/** What a failure answers on the wire, before a host renders it into a dialect envelope. */
export interface PublicErrorDecision {
  readonly code: PublicErrorCode;
  readonly status: number;
  readonly message: string;
  /** The request field the provider named when it refused the request. */
  readonly param?: string;
  /** For `provider_not_served`: the providers that can serve the request for this caller. */
  readonly providers?: readonly string[];
  /** Response headers the failure needs (the fidelity report). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Whole seconds for a Retry-After header, from the provider's own retry hint. */
  readonly retryAfter?: string;
}

export interface PublicErrorOptions {
  /**
   * Relay the provider's own reason when it refused the request as malformed
   * (scrubbed of the credentials we sent, bounded). Only an HTTP rejection
   * carries it.
   */
  readonly providerReason?: boolean;
}

export const CONTINUATION_OWNER_CAPACITY_MESSAGE = 'continuation storage capacity reached for this credential';

export function publicDecision(code: PublicErrorCode, message: string = PUBLIC_ERRORS[code].message): PublicErrorDecision {
  return { code, status: PUBLIC_ERRORS[code].status, message };
}

/**
 * The public answer for a failure the engine or core can throw. Never forwards
 * Error prose except the engine's own public refusals, and forwards provider
 * prose only for a request the provider refused, when the host opts in.
 * Host-only classes (authentication, limits, body parsing) are mapped by each
 * host before it calls this.
 */
export function publicErrorFor(error: unknown, options: PublicErrorOptions = {}): PublicErrorDecision {
  const decision = failureDecision(error, options);
  const walked = earlierWalkFailure(error);
  // An earlier member's failure of the same kind adds nothing the answer does not say.
  const earlier = walked === undefined ? undefined : failureDecision(walked.error, {});
  if (walked === undefined || earlier === undefined || earlier.code === decision.code) return decision;
  return { ...decision, message: `${decision.message}; an earlier model, ${walked.model}, failed first: ${earlier.message}` };
}

/**
 * A pin refusal's public message, the same embedded and from a gateway. When
 * no provider configured here serves the request as sent, it says what the
 * providers that have keys refuse, so the caller changes that setting rather
 * than trying another provider.
 */
export function providerNotServedPublicMessage(error: CompiledProviderNotServedError): string {
  if (error.refusal === undefined) return error.message;
  return `${error.message} The providers configured here refuse it as sent: ${failureDecision(error.refusal, {}).message}`;
}

function failureDecision(error: unknown, options: PublicErrorOptions): PublicErrorDecision {
  if (error instanceof PublicError) return publicDecision(error.code, error.message);
  if (error instanceof RequestBoundsError) return publicDecision('invalid_request', error.message);
  if (error instanceof ResponseContinuationKeyError) return publicDecision('previous_response_not_found');
  if (error instanceof ResponseContinuationInputTooLargeError) return publicDecision('continuation_too_large', STORED_TURN_TOO_LARGE_REFUSAL);
  if (error instanceof PublicToolTurnTooLargeError) return publicDecision('continuation_too_large', PUBLIC_TOOL_TURN_TOO_LARGE_REFUSAL);
  if (error instanceof ResponseContinuationBoundsError) return publicDecision('continuation_too_large', STORED_RESPONSE_TOO_LARGE_REFUSAL);
  if (error instanceof NativeFallbackCustodyCeilingError) return publicDecision('continuation_ceiling_reached');
  // Only a lease write throws this: lookups name nothing a lease could not hold.
  if (error instanceof ContinuationLeaseBoundsError) return publicDecision('continuation_too_large', CONTINUATION_STATE_TOO_LARGE_REFUSAL);
  if (error instanceof ResponseContinuationCapacityError) return publicDecision('continuation_capacity', error.scope === 'owner' ? CONTINUATION_OWNER_CAPACITY_MESSAGE : undefined);
  if (error instanceof ResponseContinuationStoreUnavailableError) return publicDecision('continuation_unavailable');
  if (error instanceof CompiledTargetPermissionError) return publicDecision('permission_denied', `permission denied: ${refusedRequestFields(error).join(', ')}`);
  // Every provider that could serve the call is turned off in the key's workspace.
  // A turn pinned to a router member the key may not reach is refused as that model is directly.
  if (error instanceof CompiledProviderExcludedError && error.foreignMember) return publicDecision('permission_denied', 'API key is not authorized for this model');
  if (error instanceof CompiledProviderExcludedError) return publicDecision('permission_denied', 'API key is not authorized for this model: its providers are turned off in the key\'s workspace');
  // Before FidelityError: a request's own provider pin is a provider limit the caller can change.
  if (error instanceof CompiledProviderNotServedError) {
    return { ...publicDecision('provider_not_served', providerNotServedPublicMessage(error)), param: PROVIDER_PIN_HEADER, providers: error.providers };
  }
  if (error instanceof ProviderPinError) return { ...publicDecision('invalid_request', error.message), param: error.param };
  if (error instanceof FidelityError) {
    if (error.phase === 'request') return publicDecision('unsupported', compiledRequestRefusalMessage(error));
    return publicDecision('unsupported', isSchemaFailureError(error)
      ? `${RESPONSE_REPRESENTATION_REFUSAL}: $.termination: the output never matched the request's schema (schema_enforcement_failed), so discard the whole turn, including any tool call in it`
      : RESPONSE_REPRESENTATION_REFUSAL);
  }
  if (error instanceof FidelityPolicyHeaderError) return publicDecision(error.code, error.message);
  if (error instanceof CompiledRouterMetadataError) {
    return publicDecision('invalid_request', error.code === 'InvalidTaskType' ? 'task_type must be a string' : 'task_type routing is unsupported');
  }
  if (error instanceof GatewayError) return gatewayErrorDecision(error);
  if (error instanceof CompiledGroupError) return groupErrorDecision(error);
  // Approved binding authority is missing or invalid: the operator's to fix.
  if (error instanceof CompiledBindingError) return publicDecision('configuration_error');
  const routerError = extractRouterErrorData(error);
  if (routerError === undefined) return publicDecision('internal_error');
  let surfaced: RouterErrorData | undefined = routerError;
  while (surfaced?.kind === 'AllRoutesFailed') surfaced = representativeFailureAttempt(surfaced)?.error;
  const decision = surfaced?.kind === 'Provider' || surfaced?.kind === 'Network' ? surfaced.admittedFidelity : undefined;
  const original = routerDecision(routerError);
  const mapped = fidelityReportWarranted(decision, decision?.policy) ? { ...original, headers: {
    ...original.headers, [FIDELITY_POLICY_ECHO_HEADER]: decision.policy, [FIDELITY_REPORT_HEADER]: fidelityReportHeader(decision),
  } } : original;
  return options.providerReason === true ? withProviderReason(mapped, error) : mapped;
}

/** The public error each serving-session refusal answers with, on every host. */
export function compiledServingRefusalError(reason: CompiledServingRefusal): PublicError {
  switch (reason.kind) {
    case 'continuation-not-authorized':
      return new PublicError('previous_response_unsupported', 'the selected compiled operation does not authorize Responses continuation');
    case 'previous-response-unsupported':
      return new PublicError('previous_response_unsupported');
    case 'previous-response-not-found':
      return new PublicError('previous_response_not_found', `previous_response_id is missing, expired, or outside this compiled ${reason.policy} continuation authority`);
    case 'unreplayable-input':
      return new PublicError('previous_response_unsupported', 'previous_response_id requires text or item-array input');
    case 'storage-not-installed':
      return new PublicError('invalid_request');
    case 'continuation-unavailable':
      return reason.stage === 'deadline'
        ? new PublicError('continuation_unavailable', 'compiled response continuation execution timed out')
        : new PublicError('continuation_unavailable');
    case 'missing-serving-handle':
      return new PublicError('invalid_upstream_response');
  }
}

function gatewayErrorDecision(error: GatewayError): PublicErrorDecision {
  switch (error.kind) {
    case 'Unauthorized': return publicDecision('invalid_api_key');
    case 'Forbidden': return publicDecision('permission_denied');
    case 'ModelNotFound': return publicDecision('model_not_found');
    case 'NotFound': return publicDecision('not_found');
    case 'PreviousResponseNotFound': return publicDecision('previous_response_not_found');
    case 'Conflict': return publicDecision('write_conflict');
    case 'PayloadTooLarge': return publicDecision('request_too_large');
    case 'CapabilityUnsupported': return publicDecision('unsupported', error instanceof CompiledInputModalityRefusal ? compiledInputModalityMessage(error) : undefined);
    case 'RateLimited': return publicDecision('rate_limited');
    case 'ProviderInvalidResponse': return publicDecision('invalid_upstream_response');
    case 'ProviderConfiguration': return publicDecision('provider_configuration_error');
    case 'ServiceUnavailable': return publicDecision('provider_unavailable');
    case 'BadRequest': return publicDecision('invalid_request');
    case 'Configuration': return publicDecision('configuration_error');
  }
}

function groupErrorDecision(error: CompiledGroupError): PublicErrorDecision {
  switch (error.kind) {
    case 'Request': return publicDecision('invalid_request');
    case 'UnsupportedRequest': return publicDecision('unsupported', compiledGroupPublicMessage(error));
    // An unavailable model is the documented model_not_found; other lookups, such as a continuation target, stay not_found.
    case 'NotFound': return publicDecision(error instanceof CompiledModelUnavailableError ? 'model_not_found' : 'not_found');
    case 'Configuration': return publicDecision('configuration_error');
  }
}

const MAX_RETRY_AFTER_SECONDS = 86_400;

function rateLimitedDecision(retryAfterMs: number | undefined): PublicErrorDecision {
  const seconds = retryAfterMs === undefined || !Number.isFinite(retryAfterMs) ? undefined : Math.max(1, Math.ceil(retryAfterMs / 1_000));
  const decision = publicDecision('rate_limited');
  return seconds === undefined || seconds > MAX_RETRY_AFTER_SECONDS ? decision : { ...decision, retryAfter: String(seconds) };
}

function routerDecision(data: RouterErrorData): PublicErrorDecision {
  // A document the caller must fix; the words say which and why.
  if (data.kind === 'DocumentInput') return publicDecision('invalid_request', documentInputPublicMessage(data));
  if (data.kind === 'AllRoutesFailed') {
    if (isUnsupportedRequest(data)) return publicDecision('unsupported');
    const representative = representativeFailureAttempt(data);
    return representative === undefined ? publicDecision('provider_unavailable') : routerDecision(representative.error);
  }
  if (data.kind === 'Network') return publicDecision(data.subkind === 'Timeout' ? 'provider_timeout' : 'provider_unavailable');
  if (data.kind === 'Configuration') return publicDecision(data.subkind === 'UnsupportedRequest' ? 'unsupported' : 'configuration_error');
  if (data.kind === 'Provider') {
    // Redirects are invalid upstream responses, not caller errors or outages.
    if (data.statusCode !== undefined && data.statusCode >= 300 && data.statusCode < 400) return publicDecision('invalid_upstream_response');
    if (data.subkind === 'Authentication' || data.subkind === 'PermissionDenied' || data.credentialFault === true || data.statusCode === 401 || data.statusCode === 403) return publicDecision('provider_configuration_error');
    if (isProviderAccountRefusal(data)) return publicDecision('provider_configuration_error', 'upstream provider account is not accepted');
    if (data.invalidResponse === true) return publicDecision('invalid_upstream_response');
    switch (data.subkind) {
      case 'RateLimit': return rateLimitedDecision(data.retryAfterMs);
      case 'ContextWindowExceeded':
      case 'ContentRisk':
      case 'SafetyBlocked': return publicDecision('unsupported');
      case 'BadRequest': return publicDecision('invalid_request');
      case 'ServerError':
      case 'ServiceUnavailable': return publicDecision('provider_unavailable');
    }
  }
  return publicDecision('internal_error');
}

function withProviderReason(mapped: PublicErrorDecision, error: unknown): PublicErrorDecision {
  if (mapped.status !== 400 && mapped.status !== 422) return mapped;
  const rejection = providerRequestRejection(error);
  if (rejection === undefined) return mapped;
  const identifiers = [
    ...(rejection.param === undefined ? [] : [`param: ${rejection.param}`]),
    ...(rejection.code === undefined ? [] : [`code: ${rejection.code}`]),
  ];
  return {
    ...mapped,
    message: `the provider rejected the request: ${rejection.message}${identifiers.length === 0 ? '' : ` (${identifiers.join(', ')})`}`,
    ...(rejection.param === undefined ? {} : { param: rejection.param }),
  };
}
