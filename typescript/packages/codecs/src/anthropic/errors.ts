// Public allowlist from Anthropic's Messages API error reference. The provider
// may add types over time, so unknown values remain private and fail closed.
// https://platform.claude.com/docs/en/api/errors
export const ANTHROPIC_ERROR_TYPES = [
  'invalid_request_error',
  'authentication_error',
  'billing_error',
  'permission_error',
  'not_found_error',
  'conflict_error',
  'request_too_large',
  'rate_limit_error',
  'api_error',
  'timeout_error',
  'overloaded_error',
] as const;

export type AnthropicErrorType = (typeof ANTHROPIC_ERROR_TYPES)[number];

const ANTHROPIC_ERROR_TYPE_SET = new Set<string>(ANTHROPIC_ERROR_TYPES);

export function knownAnthropicErrorType(value: unknown): AnthropicErrorType | undefined {
  return typeof value === 'string' && ANTHROPIC_ERROR_TYPE_SET.has(value)
    ? value as AnthropicErrorType
    : undefined;
}
