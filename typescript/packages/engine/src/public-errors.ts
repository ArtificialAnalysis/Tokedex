/**
 * The public error registry: every code compiled inference answers with, on
 * the self-host gateway and the managed Worker. The native Batch routes keep
 * their own codes for now. Each host renders these into
 * its own dialect envelopes; the codes, statuses and dialect types come only
 * from here.
 */

/** A gateway variant that can answer with a code. */
export type PublicErrorHost = 'gateway' | 'worker';

export interface PublicErrorEntry {
  readonly status: number;
  /** Whether sending the same request again can succeed without the caller changing it. */
  readonly retryable: boolean;
  /** The message a failure carries when its site has none more specific. */
  readonly message: string;
  /** What to do about it, for the docs catalogue. */
  readonly fix: string;
  readonly hosts: readonly PublicErrorHost[];
  /** OpenAI-shaped `error.type`. */
  readonly openAiType: 'invalid_request_error' | 'insufficient_quota' | 'rate_limit_error' | 'server_error' | 'api_error';
  /** Anthropic `error.type`. */
  readonly anthropicType: 'authentication_error' | 'billing_error' | 'permission_error' | 'not_found_error' | 'request_too_large' | 'rate_limit_error' | 'invalid_request_error' | 'api_error';
  /** Google `error.status`. */
  readonly googleStatus: 'INVALID_ARGUMENT' | 'UNAUTHENTICATED' | 'PERMISSION_DENIED' | 'NOT_FOUND' | 'ABORTED' | 'RESOURCE_EXHAUSTED' | 'FAILED_PRECONDITION' | 'CANCELLED' | 'INTERNAL' | 'UNAVAILABLE' | 'DEADLINE_EXCEEDED';
}

const BOTH = ['gateway', 'worker'] as const;
const GATEWAY = ['gateway'] as const;
const WORKER = ['worker'] as const;

export const PUBLIC_ERRORS = {
  invalid_request: {
    status: 400, retryable: false, message: 'invalid request', hosts: BOTH,
    fix: 'Validate the body against the dialect you called (Chat Completions, Responses, Messages or Gemini): the message names the field when the gateway can.',
    openAiType: 'invalid_request_error', anthropicType: 'invalid_request_error', googleStatus: 'INVALID_ARGUMENT',
  },
  invalid_json: {
    status: 400, retryable: false, message: 'the request body is not valid JSON', hosts: BOTH,
    fix: 'Send a JSON object body with Content-Type: application/json.',
    openAiType: 'invalid_request_error', anthropicType: 'invalid_request_error', googleStatus: 'INVALID_ARGUMENT',
  },
  previous_response_unsupported: {
    status: 400, retryable: false, message: 'previous_response_id is not installed for this dialect on this gateway', hosts: BOTH,
    fix: 'Send the whole conversation instead of previous_response_id, or use a model and endpoint whose continuation is installed; previous_response_id needs text or item-array input.',
    openAiType: 'invalid_request_error', anthropicType: 'invalid_request_error', googleStatus: 'INVALID_ARGUMENT',
  },
  invalid_api_key: {
    status: 401, retryable: false, message: 'authentication failed', hosts: BOTH,
    fix: 'Send a valid API key as a bearer token, or in x-api-key on Messages routes. On the self-host gateway the master key opens only the control plane and the dashboard; mint an inference key (tokedex_ik_…) with POST /control/v1/inference-keys or in the dashboard.',
    openAiType: 'invalid_request_error', anthropicType: 'authentication_error', googleStatus: 'UNAUTHENTICATED',
  },
  budget_exceeded: {
    status: 402, retryable: false, message: 'budget exceeded', hosts: GATEWAY,
    fix: 'Wait for the budget window named in the error to reset, or ask the operator to raise the budget.',
    openAiType: 'insufficient_quota', anthropicType: 'billing_error', googleStatus: 'RESOURCE_EXHAUSTED',
  },
  permission_denied: {
    status: 403, retryable: false, message: 'permission denied', hosts: BOTH,
    fix: 'Use a key whose allowed models, endpoints and workspace providers cover this request, or ask the operator to widen the key.',
    openAiType: 'invalid_request_error', anthropicType: 'permission_error', googleStatus: 'PERMISSION_DENIED',
  },
  price_unavailable: {
    status: 403, retryable: false, message: 'price unavailable', hosts: GATEWAY,
    fix: 'A budget applies to this key but the model has no price; ask the operator to price the model or remove the budget.',
    openAiType: 'invalid_request_error', anthropicType: 'permission_error', googleStatus: 'PERMISSION_DENIED',
  },
  key_expired: {
    status: 403, retryable: false, message: 'this API key has expired', hosts: GATEWAY,
    fix: 'Mint a new inference key, or ask the operator to extend this one.',
    openAiType: 'invalid_request_error', anthropicType: 'permission_error', googleStatus: 'PERMISSION_DENIED',
  },
  key_disabled: {
    status: 403, retryable: false, message: 'this API key is disabled', hosts: GATEWAY,
    fix: 'Ask the operator to enable the key, or use another key.',
    openAiType: 'invalid_request_error', anthropicType: 'permission_error', googleStatus: 'PERMISSION_DENIED',
  },
  key_suspended: {
    status: 403, retryable: false, message: 'this API key is suspended; contact the gateway operator', hosts: GATEWAY,
    fix: 'Contact the gateway operator; a suspended key cannot be used until they lift the suspension.',
    openAiType: 'invalid_request_error', anthropicType: 'permission_error', googleStatus: 'PERMISSION_DENIED',
  },
  policy_not_approved: {
    status: 403, retryable: false, message: 'no production access policy is approved; the operator must approve one', hosts: WORKER,
    fix: 'The operator must approve a production access policy for this release.',
    openAiType: 'invalid_request_error', anthropicType: 'permission_error', googleStatus: 'PERMISSION_DENIED',
  },
  not_found: {
    status: 404, retryable: false, message: 'not found', hosts: BOTH,
    fix: 'Check the path: the route or resource is not installed on this gateway.',
    openAiType: 'invalid_request_error', anthropicType: 'not_found_error', googleStatus: 'NOT_FOUND',
  },
  model_not_found: {
    status: 404, retryable: false, message: 'model is not available on this gateway', hosts: BOTH,
    fix: 'List the models this gateway serves with GET /v1/models and send one of their ids.',
    openAiType: 'invalid_request_error', anthropicType: 'not_found_error', googleStatus: 'NOT_FOUND',
  },
  previous_response_not_found: {
    status: 404, retryable: false, message: 'previous_response_id is missing, expired, or outside this continuation authority', hosts: BOTH,
    fix: 'Send the whole conversation, or a previous_response_id this gateway returned to the same key within the continuation retention period.',
    openAiType: 'invalid_request_error', anthropicType: 'not_found_error', googleStatus: 'NOT_FOUND',
  },
  method_not_allowed: {
    status: 405, retryable: false, message: 'The HTTP method is not allowed for this endpoint.', hosts: WORKER,
    fix: 'Use the method the endpoint documents (POST for inference).',
    // The Worker has always answered this with Google's catch-all status.
    openAiType: 'invalid_request_error', anthropicType: 'invalid_request_error', googleStatus: 'UNAVAILABLE',
  },
  write_conflict: {
    status: 409, retryable: true, message: 'configuration changed concurrently; reload the current state and retry the mutation', hosts: BOTH,
    fix: 'Reload the current state and retry.',
    openAiType: 'invalid_request_error', anthropicType: 'invalid_request_error', googleStatus: 'ABORTED',
  },
  request_too_large: {
    status: 413, retryable: false, message: 'request body too large', hosts: BOTH,
    fix: 'Send a smaller body: fewer or smaller inline files and images, which count after base64 encoding.',
    openAiType: 'invalid_request_error', anthropicType: 'request_too_large', googleStatus: 'RESOURCE_EXHAUSTED',
  },
  continuation_too_large: {
    status: 413, retryable: false, message: 'continuation state exceeds the supported limits', hosts: BOTH,
    fix: 'Start a new conversation, or shorten the history.',
    openAiType: 'invalid_request_error', anthropicType: 'request_too_large', googleStatus: 'RESOURCE_EXHAUSTED',
  },
  continuation_ceiling_reached: {
    status: 413, retryable: false, message: 'native fallback conversation reached its continuation custody ceiling', hosts: BOTH,
    fix: 'Start a new conversation, or send the history yourself without previous_response_id.',
    openAiType: 'invalid_request_error', anthropicType: 'request_too_large', googleStatus: 'RESOURCE_EXHAUSTED',
  },
  unsupported_media_type: {
    status: 415, retryable: false, message: 'Content-Type must be application/json.', hosts: WORKER,
    fix: 'Send Content-Type: application/json.',
    // The Worker has always answered this with Google's catch-all status.
    openAiType: 'invalid_request_error', anthropicType: 'invalid_request_error', googleStatus: 'UNAVAILABLE',
  },
  unsupported: {
    status: 422, retryable: false, message: 'request is not supported', hosts: BOTH,
    fix: 'Remove or change the feature the message names, or use a model that supports it; under a strict fidelity policy, allow the degradation or relax the policy.',
    openAiType: 'invalid_request_error', anthropicType: 'invalid_request_error', googleStatus: 'FAILED_PRECONDITION',
  },
  provider_not_served: {
    status: 422, retryable: false, message: 'none of the requested providers can serve this request', hosts: GATEWAY,
    fix: 'Name a provider from the error\'s providers list in x-tokedex-provider, or drop the header. An empty list means no provider with a key here can serve the request as sent: change the setting the message names, or add a key for a provider that serves it. The model\'s details in the dashboard list the providers it can use.',
    openAiType: 'invalid_request_error', anthropicType: 'invalid_request_error', googleStatus: 'FAILED_PRECONDITION',
  },
  rate_limited: {
    status: 429, retryable: true, message: 'request rate limited', hosts: BOTH,
    fix: 'Retry after the Retry-After interval, with backoff.',
    openAiType: 'rate_limit_error', anthropicType: 'rate_limit_error', googleStatus: 'RESOURCE_EXHAUSTED',
  },
  request_cancelled: {
    status: 499, retryable: false, message: 'The request was cancelled.', hosts: WORKER,
    fix: 'The client closed the request; nothing to fix unless it was not meant to.',
    openAiType: 'invalid_request_error', anthropicType: 'invalid_request_error', googleStatus: 'CANCELLED',
  },
  internal_error: {
    status: 500, retryable: false, message: 'internal server error', hosts: BOTH,
    fix: 'A gateway bug: report it with the request id.',
    openAiType: 'server_error', anthropicType: 'api_error', googleStatus: 'INTERNAL',
  },
  configuration_error: {
    status: 500, retryable: false, message: 'gateway configuration error — the operator must fix the gateway configuration', hosts: BOTH,
    fix: 'The operator must fix the gateway configuration; on the self-host gateway, its log line for the request id the message names says which.',
    openAiType: 'server_error', anthropicType: 'api_error', googleStatus: 'INTERNAL',
  },
  fidelity_report_unavailable: {
    status: 500, retryable: false, message: 'The fidelity decision exceeds the 8000-byte response-header limit.', hosts: BOTH,
    fix: 'Send the request under a stricter fidelity policy, or with fewer features that degrade.',
    openAiType: 'server_error', anthropicType: 'api_error', googleStatus: 'INTERNAL',
  },
  provider_configuration_error: {
    status: 502, retryable: false, message: 'upstream provider credentials are not accepted', hosts: BOTH,
    fix: 'The operator must fix the provider credential or account the gateway uses for this model.',
    openAiType: 'api_error', anthropicType: 'api_error', googleStatus: 'UNAVAILABLE',
  },
  invalid_upstream_response: {
    status: 502, retryable: true, message: 'upstream returned an invalid response', hosts: BOTH,
    fix: 'Retry; if it persists, the provider is answering in a shape the gateway cannot read.',
    openAiType: 'api_error', anthropicType: 'api_error', googleStatus: 'UNAVAILABLE',
  },
  provider_unavailable: {
    status: 503, retryable: true, message: 'upstream unavailable', hosts: BOTH,
    fix: 'Retry with backoff; the provider failed or could not be reached, or every provider key this request may use is cooling down.',
    openAiType: 'api_error', anthropicType: 'api_error', googleStatus: 'UNAVAILABLE',
  },
  router_unavailable: {
    status: 503, retryable: false, message: 'The requested router is unavailable.', hosts: BOTH,
    fix: 'This router has no model it can send the request to. None of its member models is enabled here, or none has the scores the router ranks by. Enable a member model that has those scores, or request a model directly.',
    openAiType: 'api_error', anthropicType: 'api_error', googleStatus: 'UNAVAILABLE',
  },
  continuation_capacity: {
    status: 503, retryable: false, message: 'continuation storage capacity reached', hosts: BOTH,
    fix: 'Send store: false or the history yourself; stored turns free up as they expire.',
    openAiType: 'api_error', anthropicType: 'api_error', googleStatus: 'UNAVAILABLE',
  },
  continuation_unavailable: {
    status: 503, retryable: true, message: 'compiled response continuation storage is unavailable', hosts: BOTH,
    fix: 'Retry with backoff, or send store: false; the continuation store did not answer in time.',
    openAiType: 'api_error', anthropicType: 'api_error', googleStatus: 'UNAVAILABLE',
  },
  limits_unavailable: {
    status: 503, retryable: true, message: 'limits unavailable', hosts: GATEWAY,
    fix: 'Retry with backoff; the spend ledger that enforces this key\'s budget is unavailable.',
    openAiType: 'api_error', anthropicType: 'api_error', googleStatus: 'UNAVAILABLE',
  },
  authorization_unavailable: {
    status: 503, retryable: true, message: 'Authorization data is unavailable.', hosts: WORKER,
    fix: 'Retry with backoff; the Worker could not read its authorization data.',
    openAiType: 'api_error', anthropicType: 'api_error', googleStatus: 'UNAVAILABLE',
  },
  release_not_ready: {
    status: 503, retryable: true, message: 'this release is still starting; retry shortly', hosts: WORKER,
    fix: 'Retry shortly; the release is still starting.',
    openAiType: 'api_error', anthropicType: 'api_error', googleStatus: 'UNAVAILABLE',
  },
  provider_timeout: {
    status: 504, retryable: true, message: 'upstream timed out', hosts: BOTH,
    fix: 'Retry, or lower the work per request (output tokens, reasoning effort).',
    openAiType: 'api_error', anthropicType: 'api_error', googleStatus: 'DEADLINE_EXCEEDED',
  },
} as const satisfies Readonly<Record<string, PublicErrorEntry>>;

export type PublicErrorCode = keyof typeof PUBLIC_ERRORS;

export const PUBLIC_ERROR_CODES = Object.freeze(Object.keys(PUBLIC_ERRORS) as PublicErrorCode[]);

export function isPublicErrorCode(code: string): code is PublicErrorCode {
  return Object.hasOwn(PUBLIC_ERRORS, code);
}

export function publicErrorEntry(code: PublicErrorCode): PublicErrorEntry {
  return PUBLIC_ERRORS[code];
}

/** A failure that already names its public code. */
export class PublicError extends Error {
  readonly code: PublicErrorCode;

  constructor(code: PublicErrorCode, message: string = PUBLIC_ERRORS[code].message, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PublicError';
    this.code = code;
  }
}
