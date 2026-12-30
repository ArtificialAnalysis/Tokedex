import { extractRouterErrorData, type AllRoutesFailedErrorData, type AttemptData, type ProviderErrorData, type RouterErrorData } from '@tokedex/core';
import { notFoundTarget } from '@tokedex/core/provider-utils';
import { requestedFileReferences } from '@tokedex/codecs/internal/input-modalities';
import type { CanonicalResponseRequest, FidelityError } from '@tokedex/core/ir';

// Typed gateway errors. By convention, no bare `new Error`
// at boundaries — every throw carries a `kind`/`subkind` so the Hono error
// handler can map it to an HTTP status + OpenAI-shaped error body without
// re-sniffing strings.

export type GatewayErrorKind =
  | 'BadRequest' // malformed wire payload (400)
  | 'Unauthorized' // missing/invalid key (401)
  | 'Forbidden' // valid key, but model not allowed for it (403)
  | 'ModelNotFound' // requested public model is absent (404)
  | 'NotFound' // control-plane resource (key/virtual-key) does not exist (404)
  | 'PreviousResponseNotFound' // previous_response_id can't be resolved (404)
  | 'CapabilityUnsupported' // resolved provider/model lacks a required cap (422)
  | 'PayloadTooLarge' // request body exceeds the configured max size (413)
  | 'Conflict' // a durable compare-and-swap refused a stale write (409)
  | 'RateLimited' // every deployment is at its TPM/RPM quota (429)
  | 'ServiceUnavailable' // the upstream or a store the request needs is unavailable (503)
  | 'ProviderConfiguration' // upstream credential was rejected or forbidden (502)
  | 'ProviderInvalidResponse' // upstream returned a malformed/empty response (502)
  | 'Configuration'; // server-side misconfig, e.g. unset api-key env (500)

// The three kind tables are exported for machine consumers (the errors.json
// docs generator) — they are the runtime source of truth for the wire contract.
export const STATUS_BY_KIND: Readonly<Record<GatewayErrorKind, number>> = {
  BadRequest: 400,
  Unauthorized: 401,
  Forbidden: 403,
  ModelNotFound: 404,
  NotFound: 404,
  PreviousResponseNotFound: 404,
  CapabilityUnsupported: 422,
  PayloadTooLarge: 413,
  Conflict: 409,
  RateLimited: 429,
  ServiceUnavailable: 503,
  ProviderConfiguration: 502,
  ProviderInvalidResponse: 502,
  Configuration: 500,
};

// Wire error codes for gateway and shared execution errors.
export const CODE_BY_KIND: Readonly<Record<GatewayErrorKind, string>> = {
  BadRequest: 'BadRequest',
  Unauthorized: 'Unauthorized',
  Forbidden: 'Forbidden',
  ModelNotFound: 'ModelNotFound',
  NotFound: 'NotFound',
  PreviousResponseNotFound: 'PreviousResponseNotFound',
  CapabilityUnsupported: 'CapabilityUnsupported',
  PayloadTooLarge: 'PayloadTooLarge',
  Conflict: 'write_conflict',
  RateLimited: 'RateLimited',
  ServiceUnavailable: 'ServiceUnavailable',
  ProviderConfiguration: 'provider_configuration_error',
  ProviderInvalidResponse: 'provider_invalid_response',
  Configuration: 'Configuration',
};

// `type` mirrors the string OpenAI uses in its `error.type` field so SDK
// error-classification logic keeps working against the gateway.
export const OPENAI_ERROR_TYPE_BY_KIND: Readonly<Record<GatewayErrorKind, string>> = {
  BadRequest: 'invalid_request_error',
  Unauthorized: 'invalid_request_error',
  Forbidden: 'invalid_request_error',
  ModelNotFound: 'invalid_request_error',
  NotFound: 'invalid_request_error',
  PreviousResponseNotFound: 'invalid_request_error',
  CapabilityUnsupported: 'invalid_request_error',
  PayloadTooLarge: 'invalid_request_error',
  Conflict: 'invalid_request_error',
  RateLimited: 'rate_limit_error',
  ServiceUnavailable: 'api_error',
  ProviderConfiguration: 'api_error',
  ProviderInvalidResponse: 'api_error',
  Configuration: 'server_error',
};

export class GatewayError extends Error {
  readonly kind: GatewayErrorKind;
  readonly status: number;
  readonly openAiType: string;
  readonly code: string;

  constructor(kind: GatewayErrorKind, message: string) {
    super(message);
    this.name = 'GatewayError';
    this.kind = kind;
    this.status = STATUS_BY_KIND[kind];
    this.openAiType = OPENAI_ERROR_TYPE_BY_KIND[kind];
    this.code = CODE_BY_KIND[kind];
  }
}

export function isGatewayError(value: unknown): value is GatewayError {
  return value instanceof GatewayError;
}

// A provider translator refusing the caller's request (an effort level with no
// carrier on that wire, adaptive thinking with a manual budget, …) is raised as
// a core `Configuration` error but is a client error, not operator misconfig;
// the multi-route runner folds per-route refusals into `AllRoutesFailed`.
export function isUnsupportedRequest(data: RouterErrorData): boolean {
  if (data.kind === 'Configuration') return data.subkind === 'UnsupportedRequest';
  if (data.kind === 'AllRoutesFailed') {
    return data.attempts.length > 0 && data.attempts.every((attempt) => isUnsupportedRequest(attempt.error));
  }
  return false;
}

// A mixed failover chain is a client error only when every attempted route
// refused the request. Otherwise preserve the last non-refusal failure rather
// than letting a final translator refusal mask an availability incident.
export function representativeFailureAttempt(data: AllRoutesFailedErrorData): AttemptData | undefined {
  return isUnsupportedRequest(data)
    ? data.attempts.at(-1)
    : data.attempts.findLast((attempt) => !isUnsupportedRequest(attempt.error));
}

/** A provider's own account of why it refused the caller's request. */
export interface ProviderRequestRejection {
  /** The upstream `error.message`, already scrubbed and bounded by the provider client. */
  readonly message: string;
  /** The upstream `error.param`, when it names one. */
  readonly param?: string;
  /** The upstream `error.code`, when it is a string. */
  readonly code?: string;
}

export const SIGNED_SEARCH_RECOVERY = 'Cannot replay signed thinking after the conversation or tools changed. Replay the complete original history with the same tools, model and provider, or start a new conversation with the visible answer and source URLs as plain text.';

// Field names and codes are identifiers. Keep prose in those slots out.
const UPSTREAM_IDENTIFIER = /^[A-Za-z0-9_.:[\]-]{1,128}$/u;

/**
 * The provider's reason for a request it refused as malformed or too large,
 * so a caller can learn that a model pins `temperature`. Only these classes
 * qualify: a credential, rate-limit, or server failure is not the caller's to
 * fix, and credential faults are where providers quote keys.
 */
export function providerRequestRejection(error: unknown): ProviderRequestRejection | undefined {
  const data = extractRouterErrorData(error);
  const classified = data?.kind === 'AllRoutesFailed' ? representativeFailureAttempt(data)?.error : data;
  if (classified?.kind !== 'Provider' || !isCallerRejection(classified)) return undefined;
  const message = classified.upstream?.message;
  if (message === undefined || message === '') return undefined;
  const detail = upstreamErrorIdentifiers(classified.upstream?.body);
  // Google reports operator faults (an unsupported account region, billing)
  // as a 400 FAILED_PRECONDITION. The client's own classification comes first:
  // a long body is truncated past parsing while its message survives.
  if (classified.providerType === 'FAILED_PRECONDITION' || detail.status === 'FAILED_PRECONDITION') return undefined;
  if (classified.statusCode === 400 && classified.providerType === 'invalid_request_error'
    && /prefix_mismatch_behavior|thinking\.block_binding|signed (?:thinking|context).*?(?:prefix|changed)/iu.test(message)) {
    return { message: SIGNED_SEARCH_RECOVERY };
  }
  const invalidThinkingSignature = classified.provider === 'anthropic' && classified.providerType === 'invalid_request_error'
    && classified.statusCode === 400 && /^messages\.\d+\.content\.\d+: Invalid `signature` in `thinking` block\.?$/u.test(message);
  return {
    message: invalidThinkingSignature
      ? `${message.replace(/\.$/u, '')}. Start a new session after switching providers or models, or replay the original unmodified thinking with the same provider and model.`
      : message,
    ...(detail.param === undefined ? {} : { param: detail.param }),
    ...(detail.code === undefined ? {} : { code: detail.code }),
  };
}

// Billing (402) and account state such as a suspension (412): the provider
// will not serve this account now. That is the operator's to fix, not the
// caller's, and another member's account may still serve.
const PROVIDER_ACCOUNT_STATUSES: ReadonlySet<number> = new Set([402, 412]);

export function isProviderAccountRefusal(data: ProviderErrorData): boolean {
  return data.credentialFault !== true
    && data.invalidResponse !== true
    && data.statusCode !== undefined
    && PROVIDER_ACCOUNT_STATUSES.has(data.statusCode);
}

type Fields = Readonly<Record<string, unknown>>;

function fields(value: unknown): Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

function someEntry(value: unknown, matches: (entry: Fields) => boolean): boolean {
  return Array.isArray(value) && value.some((entry: unknown) => matches(fields(entry)));
}

function hasContainer(value: unknown): boolean {
  const container = fields(value);
  return typeof value === 'string' || container['id'] != null || container['containerId'] != null || container['container_id'] != null
    || [container['fileIds'], container['file_ids']].some((ids) => Array.isArray(ids) && ids.length > 0)
    || someEntry(container['skills'], (skill) => skill['skill_id'] != null || skill['skillId'] != null);
}

function toolsReferenceResource(tools: unknown): boolean {
  return someEntry(tools, (tool) => {
    const config = fields(tool['config']);
    switch (tool['type']) {
      case 'code_interpreter': return hasContainer(tool['container']);
      case 'image_generation': {
        const extension = fields(fields(tool['extensions'])['openai.responses']);
        return [tool['inputImageMask'], tool['input_image_mask'], extension['input_image_mask']].some((mask) => hasFileId(fields(mask)));
      }
      case 'file_search': return tool['vectorStoreIds'] != null || tool['vector_store_ids'] != null;
      case 'shell':
      case 'function_shell': return hasContainer(tool['environment']) || hasContainer(config['environment']);
      case 'namespace':
      case 'tool_search':
      case 'deferred': return toolsReferenceResource(tool['tools']) || toolsReferenceResource(config['tools']);
      default: return false;
    }
  });
}

function hasFileId(value: Fields): boolean {
  return value['fileId'] != null || value['file_id'] != null;
}

function itemReferencesResource(item: Fields): boolean {
  switch (item['type']) {
    case 'item_reference':
    case 'code_interpreter_call': return true;
    case 'shell_call': return hasContainer(item['environment']);
    case 'file_search_call': return someEntry(item['results'], hasFileId);
    case 'additional_tools':
    case 'tool_search_output': return toolsReferenceResource(item['tools']);
    case 'message': return someEntry(item['content'], (part) => part['type'] === 'output_text' && someEntry(part['annotations'], hasFileId));
    default: return false;
  }
}

function referencesResource(request: CanonicalResponseRequest): boolean {
  const { providerOptions: options, extensions } = request;
  if (requestedFileReferences(request).length > 0
    || hasContainer(options?.anthropic?.container) || hasContainer(options?.other?.['anthropic']?.['container'])
    || hasContainer(extensions?.['anthropic.messages']?.['container'])
    || options?.google?.cachedContent != null || options?.other?.['google']?.['cachedContent'] != null
    || extensions?.['google.gemini']?.['cachedContent'] != null) return true;
  return [fields(request), fields(request.extensions?.['openai.responses'])].some((root) =>
    root['previousResponseId'] != null || root['previous_response_id'] != null || root['conversation'] != null
    || root['prompt'] != null || root['batch'] != null || root['batchId'] != null || root['batch_id'] != null
    || someEntry(root['input'], itemReferencesResource) || someEntry(root['instructions'], itemReferencesResource)
    || toolsReferenceResource(root['tools']));
}

function privateModel(model: string): boolean {
  return model.startsWith('ft:') || model.startsWith('ft-') || model.includes(':ft-') || model.includes('.ft-')
    || model.includes(':peft:') || model.startsWith('tunedModels/') || model.startsWith('arn:')
    || (model.startsWith('accounts/') && !model.startsWith('accounts/fireworks/models/'));
}

export function canFailOver404(data: ProviderErrorData, request: CanonicalResponseRequest, customServer = false): boolean {
  return matchesMissingModel(data, request, !customServer) && !privateModel(data.model) && !privateModel(request.model);
}

export function matchesMissingModel(data: ProviderErrorData, request: CanonicalResponseRequest, allowUnspecified = false): boolean {
  if (data.statusCode !== 404 || data.credentialFault === true || data.invalidResponse === true || !data.model
    || referencesResource(request)) return false;
  const { upstream } = data;
  if (!upstream || (upstream.truncated && !upstream.notFound)) return false;
  const target = upstream.notFound ?? notFoundTarget(upstream.body, data.model);
  return target === 'model' || (allowUnspecified && target === 'unspecified');
}

// Provider clients classify every unmapped 4xx as BadRequest, so the status
// narrows it: a 404 names the native model, and the others are not the
// caller's to fix.
const CALLER_REJECTION_STATUSES: ReadonlySet<number> = new Set([400, 413, 422]);

function isCallerRejection(data: ProviderErrorData): boolean {
  if (data.credentialFault === true || data.invalidResponse === true) return false;
  if (data.subkind !== 'BadRequest' && data.subkind !== 'ContextWindowExceeded') return false;
  return data.statusCode === undefined ? data.subkind === 'ContextWindowExceeded' : CALLER_REJECTION_STATUSES.has(data.statusCode);
}

function upstreamErrorIdentifiers(body: string | undefined): { readonly param?: string; readonly code?: string; readonly status?: string } {
  if (body === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {};
  }
  const inner = typeof parsed === 'object' && parsed !== null ? (parsed as { readonly error?: unknown }).error : undefined;
  if (typeof inner !== 'object' || inner === null) return {};
  const identifier = (value: unknown): string | undefined =>
    typeof value === 'string' && UPSTREAM_IDENTIFIER.test(value) ? value : undefined;
  const param = identifier((inner as { readonly param?: unknown }).param);
  const code = identifier((inner as { readonly code?: unknown }).code);
  const status = identifier((inner as { readonly status?: unknown }).status);
  return { ...(param === undefined ? {} : { param }), ...(code === undefined ? {} : { code }), ...(status === undefined ? {} : { status }) };
}

const MAX_NAMED_FIELDS = 5;
const MAX_FIELD_PATH_CHARS = 128;
// Both are reported at the input, the one path a decision can name.
const PLACED_IN_CONVERSATION = /^provider\.degradation\.[a-z_]+\.(?:unknown_field|conversation_detail)_omitted$/u;

/**
 * The canonical request paths a strict-fidelity refusal could not carry, for
 * the public error: `$.logprobs`, or `$.reasoning.display` for a Messages
 * `thinking.display`. They are our analyzers' structural paths, not values,
 * so naming them discloses nothing the caller did not send.
 */
export function refusedRequestFields(error: FidelityError): readonly string[] {
  const paths = [...new Set(error.issues.flatMap((issue) => {
    // An unavailable continuation target names the item it leased; the fields it could not encode say why.
    if (issue.code === 'router.continuation.affinity_unavailable') return [issue.path, ...issue.relatedPaths ?? []];
    return PLACED_IN_CONVERSATION.test(issue.code ?? '') ? issue.relatedPaths ?? [] : [issue.path];
  }).filter((path) => path !== ''))];
  const named = paths.slice(0, MAX_NAMED_FIELDS).map((path) => path.length > MAX_FIELD_PATH_CHARS ? `${path.slice(0, MAX_FIELD_PATH_CHARS)}…` : path);
  return paths.length > MAX_NAMED_FIELDS ? [...named, `and ${paths.length - MAX_NAMED_FIELDS} more`] : named;
}
