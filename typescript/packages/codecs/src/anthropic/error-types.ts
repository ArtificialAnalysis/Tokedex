import { RouterError, type ProviderErrorData } from '@tokedex/core';

// The Messages API `error.type` vocabulary and the HTTP status each type is
// documented with (https://platform.claude.com/docs/en/api/errors). A closed list: an
// upstream type is admitted onto client-facing surfaces only when it is one of
// these, so what crosses is always one of our own literals.
export const ANTHROPIC_ERROR_TYPE_STATUS = {
  invalid_request_error: 400,
  authentication_error: 401,
  billing_error: 402,
  permission_error: 403,
  not_found_error: 404,
  request_too_large: 413,
  rate_limit_error: 429,
  api_error: 500,
  conflict_error: 409,
  timeout_error: 504,
  overloaded_error: 529,
} as const;
export type AnthropicErrorType = keyof typeof ANTHROPIC_ERROR_TYPE_STATUS;

export function isAnthropicErrorType(value: unknown): value is AnthropicErrorType {
  return typeof value === 'string' && Object.hasOwn(ANTHROPIC_ERROR_TYPE_STATUS, value);
}

// The upstream's own type for a provider error, admitted only when it agrees
// with the status being served: OpenAI labels its 401 `invalid_request_error`
// too, and that label must not displace the status-derived type. With no
// served status (a terminal stream frame) the error's own status stands in,
// and a status-less error agrees with its type by construction.
export function anthropicErrorTypeOf(err: unknown, status?: number): AnthropicErrorType | undefined {
  if (!(err instanceof RouterError) || err.data.kind !== 'Provider') return undefined;
  const type = err.data.providerType;
  if (!isAnthropicErrorType(type)) return undefined;
  const served = status ?? err.data.statusCode ?? ANTHROPIC_ERROR_TYPE_STATUS[type];
  return ANTHROPIC_ERROR_TYPE_STATUS[type] === served ? type : undefined;
}

export function anthropicErrorTypeForStatus(status: number): AnthropicErrorType {
  switch (status) {
    case 400:
      return 'invalid_request_error';
    case 401:
      return 'authentication_error';
    case 403:
      return 'permission_error';
    case 404:
      return 'not_found_error';
    case 413:
      return 'request_too_large';
    case 429:
      return 'rate_limit_error';
    case 529:
      return 'overloaded_error';
    default:
      return 'api_error';
  }
}

// A stream error event's documented type as the failure its HTTP status would
// be: the status the type is documented with, and the subkind that status
// classifies as, so retry and failover treat it as they treat the HTTP error.
export function anthropicStreamFailure(error: { readonly code: string }): Pick<ProviderErrorData, 'subkind' | 'statusCode' | 'providerType'> | undefined {
  const type = error.code;
  if (!isAnthropicErrorType(type)) return undefined;
  const statusCode: number = ANTHROPIC_ERROR_TYPE_STATUS[type];
  const subkind = statusCode === 401 ? 'Authentication' : statusCode === 403 ? 'PermissionDenied' : statusCode === 429 ? 'RateLimit'
    : statusCode === 529 ? 'ServiceUnavailable' : statusCode >= 500 || statusCode === 408 || statusCode === 409 ? 'ServerError' : 'BadRequest';
  return { subkind, statusCode, providerType: type };
}
