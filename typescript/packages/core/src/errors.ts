// Errors flow as data internally; classes materialize only at the chat()
// boundary so user-land `instanceof` still works.

import type { CanonicalNode, JsonObject } from './ir/values.js';
import type { CanonicalResponse, ModelInvocationResult, ResponseError } from './ir/response.js';
import type { FidelityDecision } from './ir/fidelity-types.js';
import type { ModelStreamEvent } from './ir/stream-events.js';
import { notFoundTarget } from './not-found.js';
import { fidelityDecisionSchema } from './ir/schemas.js';

/**
 * Subkind unions are derived from exported runtime arrays so machine consumers
 * (the errors.json docs generator, port conformance checks) enumerate the same
 * single source the types come from.
 */
export const PROVIDER_ERROR_SUBKINDS = [
  'Authentication',
  'PermissionDenied',
  'RateLimit',
  'ContextWindowExceeded',
  'BadRequest',
  'ServerError',
  'ServiceUnavailable',
  'ContentRisk',
  'SafetyBlocked',
] as const;
/** Classification of an upstream provider failure. */
export type ProviderErrorSubkind = (typeof PROVIDER_ERROR_SUBKINDS)[number];

/** A failure reported by, or while handling the response of, an upstream provider. */
export interface ProviderErrorData {
  /** Error kind discriminant: a provider failure. */
  readonly kind: 'Provider';
  /** The fidelity decision made for the request before dispatch, when it got that far. */
  readonly admittedFidelity?: FidelityDecision;
  /** Classification of the failure. */
  readonly subkind: ProviderErrorSubkind;
  /** Name of the provider client that failed. */
  readonly provider: string;
  /** Model the failed attempt was routed to. */
  readonly model: string;
  /** Upstream HTTP status, when the failure came from an HTTP response. */
  readonly statusCode?: number;
  /** Operator-facing description. It can carry upstream prose, so do not show it to callers; use `clientSafeErrorMessage`. */
  readonly message: string;
  /**
   * The upstream provider error's OWN structured fields, lifted verbatim from the
   * error response JSON (e.g. OpenAI-shaped `error.code` / `error.type`) — the
   * secret-free classification an observer can surface without touching the
   * freeform `message`. Absent when the upstream gave none.
   */
  readonly providerCode?: string;
  /** The upstream's own error type string; see `providerCode`. */
  readonly providerType?: string;
  /**
   * The provider transport succeeded but its success payload was not valid for
   * the declared wire contract. Provider clients set this typed marker so
   * gateways can distinguish an invalid upstream response from configuration
   * errors without overloading the provider's own code/type namespace.
   */
  readonly invalidResponse?: true;
  /**
   * The upstream rejected the credential we presented, although its status and
   * class do not say so (Gemini answers a bad or expired key with HTTP 400
   * INVALID_ARGUMENT, reason API_KEY_INVALID). Provider clients set this typed
   * marker so `clientSafeErrorMessage` withholds the upstream's prose, as it
   * does for a 401/403; it deliberately leaves the subkind and status alone.
   */
  readonly credentialFault?: true;
  /**
   * The upstream refused signed reasoning state carried in the request because
   * another host issued it (Gemini on Google AI Studio and on Vertex each
   * answer the other's thought signature with HTTP 400 INVALID_ARGUMENT,
   * "Corrupted thought signature" or "Invalid thought signature"). Provider
   * clients set this typed marker so a Group served from more than one
   * continuation domain can retry on a member of another domain; it leaves the
   * subkind and status alone.
   */
  readonly signedStateRejected?: true;
  /**
   * A short classification phrase WE authored, safe to publish on a
   * client-facing surface. `message` is untrusted at this layer — a
   * provider client may embed the upstream's prose or a V8 `SyntaxError` that
   * quotes raw upstream bytes — so `clientSafeErrorMessage` drops it wholesale
   * and cannot tell the two apart. This field is the opt-in escape hatch for the
   * part that IS ours: it carries the WHY of a failure the caller otherwise
   * cannot distinguish (a malformed SSE frame vs any other ServerError), which
   * matters most on the post-commit stream seam, where there is no HTTP status
   * left to classify with.
   *
   * The contract is narrow and the burden is on the SETTER: a literal we wrote,
   * interpolating only values we control (never `e.message`, never a response
   * body, never a URL, never a credential). If you cannot say that of a string,
   * it belongs in `message`, not here.
   */
  readonly clientSafeDetail?: string;
  /** Delay in milliseconds the upstream asked for before a retry, when it said. */
  readonly retryAfterMs?: number;
  /** Request identifier the upstream returned, when it returned one. */
  readonly requestId?: string;
  /**
   * The upstream's own HTTP error response, captured at the provider client's
   * HTTP-error site so a provider rejection stays diagnosable. It is
   * UPSTREAM prose: scrubbed of the credentials the client sent (exact-value,
   * see `redactSecret`) and truncated, but otherwise untrusted. Build it with
   * `upstreamErrorBody`. Operator surfaces (the request log) carry it always;
   * `clientSafeErrorMessage` publishes its `message` only when an embedder opts in.
   */
  readonly upstream?: UpstreamErrorBody;
  /** The upstream error payload as received, carried opaquely. */
  readonly raw?: unknown;
}

/** An upstream HTTP error response, scrubbed of credentials and bounded in length. */
export interface UpstreamErrorBody {
  /** The full, bounded 404 classification before clipping the diagnostic preview. */
  readonly notFound?: 'model' | 'unspecified' | 'other';
  /** The upstream HTTP status. */
  readonly status: number;
  /** The response body text, scrubbed, at most `UPSTREAM_ERROR_BODY_MAX_CHARS`. */
  readonly body: string;
  /** The body's own `error.message` when it has one, scrubbed and bounded. */
  readonly message?: string;
  /** Present when `body` or `message` was cut to its bound. */
  readonly truncated?: true;
}

/** Most characters of an upstream response body that are kept. */
export const UPSTREAM_ERROR_BODY_MAX_CHARS = 2048;
/** Most characters of an upstream error message that are kept. */
export const UPSTREAM_ERROR_MESSAGE_MAX_CHARS = 1024;

/** Every network failure subkind. */
export const NETWORK_ERROR_SUBKINDS = ['Timeout', 'Abort', 'ConnectionRefused', 'DnsFailure', 'Other'] as const;
/** Classification of a network failure. */
export type NetworkErrorSubkind = (typeof NETWORK_ERROR_SUBKINDS)[number];

/** A failure to reach the provider or to finish the exchange, with no usable HTTP response. */
export interface NetworkErrorData {
  /** Error kind discriminant: a network failure. */
  readonly kind: 'Network';
  /** The fidelity decision made for the request before dispatch, when it got that far. */
  readonly admittedFidelity?: FidelityDecision;
  /** Classification of the failure. */
  readonly subkind: NetworkErrorSubkind;
  /** Name of the provider client that failed. */
  readonly provider: string;
  /** Model the failed attempt was routed to. */
  readonly model: string;
  /** Operator-facing description. It can include the upstream URL, so do not show it to callers. */
  readonly message: string;
  /** The underlying error, carried opaquely. */
  readonly cause?: unknown;
}

/** Every configuration failure subkind. */
export const CONFIGURATION_ERROR_SUBKINDS = ['ProviderAuthorBug', 'InvalidConfig', 'UnsupportedRequest', 'Other'] as const;
/** Classification of a configuration failure. */
export type ConfigurationErrorSubkind = (typeof CONFIGURATION_ERROR_SUBKINDS)[number];

/** A failure caused by how the router, a route or a provider is set up or called, not by the upstream. */
export interface ConfigurationErrorData {
  /** Error kind discriminant: a configuration failure. */
  readonly kind: 'Configuration';
  /** Classification of the failure. */
  readonly subkind: ConfigurationErrorSubkind;
  /** Description of what is misconfigured. It names settings rather than their values, except that a `ProviderAuthorBug` message quotes the error the provider threw. */
  readonly message: string;
  /** The underlying error, carried opaquely. */
  readonly cause?: unknown;
}

/** One failed attempt on one route. */
export interface AttemptData {
  /** Provider name and model the attempt was made against. */
  readonly route: { readonly provider: string; readonly model: string };
  /** Why the attempt failed. */
  readonly error: RouterErrorData;
  /** How long the attempt took, in milliseconds. */
  readonly durationMs: number;
  /** When the attempt started, as an ISO 8601 timestamp. */
  readonly startedAt: string;
}

/** Every route was tried and failed. */
export interface AllRoutesFailedErrorData {
  /** Error kind discriminant: every route failed. */
  readonly kind: 'AllRoutesFailed';
  /** The failed attempts, in the order they were made. */
  readonly attempts: ReadonlyArray<AttemptData>;
  /** Operator-facing description that ends with the last attempt's error classification (its subkind, or its kind). */
  readonly message: string;
}

/** Every tool execution failure subkind. */
export const TOOL_EXECUTION_ERROR_SUBKINDS = [
  'ToolNotFound',
  'NoExecuteCallback',
  'ArgValidationFailed',
  'ExecuteFailed',
  'Other',
] as const;
/** Classification of a tool execution failure. */
export type ToolExecutionErrorSubkind = (typeof TOOL_EXECUTION_ERROR_SUBKINDS)[number];

/** A tool call the model requested could not be run or its arguments were invalid. */
export interface ToolExecutionErrorData {
  /** Error kind discriminant: a tool execution failure. */
  readonly kind: 'ToolExecution';
  /** Classification of the failure. */
  readonly subkind: ToolExecutionErrorSubkind;
  /** Name of the tool the model called. */
  readonly toolName: string;
  /** Id of the tool call that failed. */
  readonly toolCallId: string;
  /** Description of the failure. */
  readonly message: string;
  /** The underlying error, carried opaquely. */
  readonly cause?: unknown;
}

/** Every structured output failure subkind. */
export const STRUCTURED_OUTPUT_ERROR_SUBKINDS = ['InvalidJson', 'SchemaValidationFailed'] as const;
/** Classification of a structured output failure. */
export type StructuredOutputErrorSubkind = (typeof STRUCTURED_OUTPUT_ERROR_SUBKINDS)[number];

/** The model's reply could not be turned into the requested structured value. */
export interface StructuredOutputErrorData {
  /** Error kind discriminant: a structured output failure. */
  readonly kind: 'StructuredOutput';
  /** Whether the reply was not JSON or did not match the schema. */
  readonly subkind: StructuredOutputErrorSubkind;
  /** Description of the failure. */
  readonly message: string;
  /** The underlying parse or validation error, carried opaquely. */
  readonly cause?: unknown;
}

/** Every document input failure subkind. */
export const DOCUMENT_INPUT_ERROR_SUBKINDS = ['InvalidDocument'] as const;
/** Classification of a document input failure. */
export type DocumentInputErrorSubkind = (typeof DOCUMENT_INPUT_ERROR_SUBKINDS)[number];

/** Why a document could not be read; each is the caller's to fix. */
export const DOCUMENT_INPUT_REASONS = [
  'unreachable',
  'url-refused',
  'too-large',
  'unsupported-type',
] as const;
/** One reason a document could not be read. */
export type DocumentInputReason = (typeof DOCUMENT_INPUT_REASONS)[number];

/** A bound on all of one request's documents together, rather than on one document. */
export interface DocumentRequestLimit {
  /** What the limit counts: documents or bytes. */
  readonly unit: 'documents' | 'bytes';
  /** The largest count of `unit` allowed for one request. */
  readonly maximum: number;
}

/**
 * A document in the request could not be turned into what the upstream
 * reads: its URL could not be fetched, or did not serve a PDF within the
 * limits. It is raised before the provider is called, so it says nothing
 * about the provider's health.
 */
export interface DocumentInputErrorData {
  /** Error kind discriminant: a document input failure. */
  readonly kind: 'DocumentInput';
  /** Classification of the failure. */
  readonly subkind: DocumentInputErrorSubkind;
  /** Why the document could not be read. */
  readonly reason: DocumentInputReason;
  /** The document's canonical request path, such as `$.input[0].content[1]`. */
  readonly path?: string;
  /** The HTTP status the document URL answered with. */
  readonly statusCode?: number;
  /** An image the router fetched for an upstream that reads images only inline; otherwise a document. */
  readonly attachment?: 'image';
  /** For `too-large`: the request's documents together exceeded this, whatever each one's size. */
  readonly requestLimit?: DocumentRequestLimit;
  /** For operators. A caller is told only `documentInputPublicMessage`. */
  readonly message: string;
  /** The underlying error, carried opaquely. */
  readonly cause?: unknown;
}

/** The data behind any router error, discriminated by `kind`. */
export type RouterErrorData =
  | ProviderErrorData
  | NetworkErrorData
  | ConfigurationErrorData
  | AllRoutesFailedErrorData
  | ToolExecutionErrorData
  | StructuredOutputErrorData
  | DocumentInputErrorData;

// This versioned global symbol is the one intentional interoperability seam
// between separately bundled copies of core.  `instanceof` remains useful for
// local subclass ergonomics, but cannot cross an embedder's bundle boundary.
const ROUTER_ERROR_BRAND = Symbol.for('@tokedex/core/router-error.v1');

const ABSENT = Symbol('absent');
const INVALID = Symbol('invalid');

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

/** Read own data properties only: a foreign error must not run caller accessors. */
function ownValue(object: object, key: PropertyKey): unknown | typeof ABSENT | typeof INVALID {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor === undefined) return ABSENT;
    if (descriptor.get !== undefined || descriptor.set !== undefined) return INVALID;
    return descriptor.value;
  } catch {
    return INVALID;
  }
}

function ownString(object: object, key: PropertyKey): string | typeof INVALID {
  const value = ownValue(object, key);
  return typeof value === 'string' ? value : INVALID;
}

function ownFiniteNumber(object: object, key: PropertyKey): number | typeof INVALID {
  const value = ownValue(object, key);
  return typeof value === 'number' && Number.isFinite(value) ? value : INVALID;
}

function optionalString(object: object, key: string): string | typeof ABSENT | typeof INVALID {
  const value = ownValue(object, key);
  return value === ABSENT || typeof value === 'string' ? value : INVALID;
}

function optionalFiniteNumber(object: object, key: string): number | typeof ABSENT | typeof INVALID {
  const value = ownValue(object, key);
  return value === ABSENT || (typeof value === 'number' && Number.isFinite(value)) ? value : INVALID;
}

function optionalOpaque(object: object, key: string): unknown | typeof ABSENT | typeof INVALID {
  return ownValue(object, key);
}

function optionalDocumentRequestLimit(object: object): DocumentRequestLimit | typeof ABSENT | typeof INVALID {
  const value = ownValue(object, 'requestLimit');
  if (value === ABSENT) return ABSENT;
  if (!isObject(value)) return INVALID;
  const unit = ownValue(value, 'unit');
  const maximum = ownValue(value, 'maximum');
  if ((unit !== 'documents' && unit !== 'bytes') || typeof maximum !== 'number' || !Number.isSafeInteger(maximum) || maximum < 0) return INVALID;
  return Object.freeze({ unit, maximum });
}

function optionalValue(key: string, value: unknown | typeof ABSENT): Record<string, unknown> {
  return value === ABSENT ? {} : { [key]: value };
}

function optionalUpstream(object: object): UpstreamErrorBody | typeof ABSENT | typeof INVALID {
  const value = ownValue(object, 'upstream');
  if (value === ABSENT) return ABSENT;
  if (!isObject(value)) return INVALID;
  const status = ownFiniteNumber(value, 'status');
  const body = ownString(value, 'body');
  const message = optionalString(value, 'message');
  const truncated = ownValue(value, 'truncated');
  const notFound = ownValue(value, 'notFound');
  if (notFound !== ABSENT && notFound !== 'model' && notFound !== 'other' && notFound !== 'unspecified') return INVALID;
  if (status === INVALID || body === INVALID || message === INVALID || (truncated !== ABSENT && truncated !== true)) return INVALID;
  return Object.freeze({
    status, body, ...optionalValue('message', message), ...optionalValue('truncated', truncated),
    ...optionalValue('notFound', notFound),
  });
}

function optionalAdmittedFidelity(object: object): FidelityDecision | typeof ABSENT {
  try {
    let remaining = 16_384;
    const copy = (value: unknown, depth: number): unknown => {
      if (--remaining < 0 || depth > 8) throw new Error('Invalid fidelity');
      if (value === undefined || typeof value === 'string') return value;
      if (!isObject(value)) throw new Error('Invalid fidelity');
      if (Array.isArray(value)) {
        const length = ownFiniteNumber(value, 'length');
        if (length === INVALID || !Number.isSafeInteger(length) || length < 0 || length > remaining) throw new Error('Invalid fidelity');
        return Object.freeze(Array.from({ length }, (_, index) => copy(ownValue(value, String(index)), depth + 1)));
      }
      return Object.freeze(Object.fromEntries(Reflect.ownKeys(value).map((key) => {
        if (typeof key !== 'string') throw new Error('Invalid fidelity');
        return [key, copy(ownValue(value, key), depth + 1)];
      })));
    };
    const parsed = fidelityDecisionSchema.safeParse(copy(ownValue(object, 'admittedFidelity'), 0));
    return parsed.success ? copy(parsed.data, 0) as FidelityDecision : ABSENT;
  } catch {
    return ABSENT;
  }
}

function inSubkinds(value: unknown, values: readonly string[]): boolean {
  return typeof value === 'string' && values.includes(value);
}

function captureAttempts(value: unknown, ancestors: WeakSet<object>): readonly AttemptData[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const length = ownFiniteNumber(value, 'length');
  if (length === INVALID || !Number.isInteger(length) || length < 0) return undefined;
  const attempts: AttemptData[] = [];
  for (let index = 0; index < length; index += 1) {
    const attempt = ownValue(value, String(index));
    if (!isObject(attempt)) return undefined;
    const route = ownValue(attempt, 'route');
    const durationMs = ownFiniteNumber(attempt, 'durationMs');
    const startedAt = ownString(attempt, 'startedAt');
    const error = ownValue(attempt, 'error');
    if (!isObject(route) || durationMs === INVALID || startedAt === INVALID) return undefined;
    const provider = ownString(route, 'provider');
    const model = ownString(route, 'model');
    const capturedError = captureRouterErrorData(error, ancestors);
    if (provider === INVALID || model === INVALID || capturedError === undefined) return undefined;
    attempts.push(Object.freeze({
      route: Object.freeze({ provider, model }), error: capturedError, durationMs, startedAt,
    }));
  }
  return Object.freeze(attempts);
}

function captureRouterErrorData(value: unknown, ancestors: WeakSet<object>): RouterErrorData | undefined {
  if (!isObject(value) || ancestors.has(value)) return undefined;
  ancestors.add(value);
  try {
    const kind = ownValue(value, 'kind');
    const subkind = ownValue(value, 'subkind');
    const message = ownString(value, 'message');
    if (message === INVALID) return undefined;

    if (kind === 'Provider' && inSubkinds(subkind, PROVIDER_ERROR_SUBKINDS)) {
      const provider = ownString(value, 'provider');
      const model = ownString(value, 'model');
      const statusCode = optionalFiniteNumber(value, 'statusCode');
      const providerCode = optionalString(value, 'providerCode');
      const providerType = optionalString(value, 'providerType');
      const invalidResponse = ownValue(value, 'invalidResponse');
      const credentialFault = ownValue(value, 'credentialFault');
      const signedStateRejected = ownValue(value, 'signedStateRejected');
      const clientSafeDetail = optionalString(value, 'clientSafeDetail');
      const retryAfterMs = optionalFiniteNumber(value, 'retryAfterMs');
      const requestId = optionalString(value, 'requestId');
      const upstream = optionalUpstream(value);
      const raw = optionalOpaque(value, 'raw');
      if (
        provider === INVALID || model === INVALID || statusCode === INVALID || providerCode === INVALID ||
        providerType === INVALID || (invalidResponse !== ABSENT && invalidResponse !== true) ||
        (credentialFault !== ABSENT && credentialFault !== true) ||
        (signedStateRejected !== ABSENT && signedStateRejected !== true) ||
        clientSafeDetail === INVALID || retryAfterMs === INVALID || requestId === INVALID || upstream === INVALID ||
        raw === INVALID
      ) return undefined;
      return Object.freeze({
        kind, subkind, provider, model, message,
        ...optionalValue('admittedFidelity', optionalAdmittedFidelity(value)),
        ...optionalValue('statusCode', statusCode), ...optionalValue('providerCode', providerCode),
        ...optionalValue('providerType', providerType), ...optionalValue('invalidResponse', invalidResponse),
        ...optionalValue('credentialFault', credentialFault),
        ...optionalValue('signedStateRejected', signedStateRejected),
        ...optionalValue('clientSafeDetail', clientSafeDetail), ...optionalValue('retryAfterMs', retryAfterMs),
        ...optionalValue('requestId', requestId), ...optionalValue('upstream', upstream), ...optionalValue('raw', raw),
      }) as ProviderErrorData;
    }

    if (kind === 'Network' && inSubkinds(subkind, NETWORK_ERROR_SUBKINDS)) {
      const provider = ownString(value, 'provider');
      const model = ownString(value, 'model');
      const cause = optionalOpaque(value, 'cause');
      if (provider === INVALID || model === INVALID || cause === INVALID) return undefined;
      return Object.freeze({ kind, subkind, provider, model, message,
        ...optionalValue('admittedFidelity', optionalAdmittedFidelity(value)), ...optionalValue('cause', cause) }) as NetworkErrorData;
    }

    if (kind === 'Configuration' && inSubkinds(subkind, CONFIGURATION_ERROR_SUBKINDS)) {
      const cause = optionalOpaque(value, 'cause');
      if (cause === INVALID) return undefined;
      return Object.freeze({ kind, subkind, message, ...optionalValue('cause', cause) }) as ConfigurationErrorData;
    }

    if (kind === 'AllRoutesFailed' && subkind === ABSENT) {
      const attempts = captureAttempts(ownValue(value, 'attempts'), ancestors);
      if (attempts === undefined) return undefined;
      return Object.freeze({ kind, attempts, message });
    }

    if (kind === 'ToolExecution' && inSubkinds(subkind, TOOL_EXECUTION_ERROR_SUBKINDS)) {
      const toolName = ownString(value, 'toolName');
      const toolCallId = ownString(value, 'toolCallId');
      const cause = optionalOpaque(value, 'cause');
      if (toolName === INVALID || toolCallId === INVALID || cause === INVALID) return undefined;
      return Object.freeze({ kind, subkind, toolName, toolCallId, message, ...optionalValue('cause', cause) }) as ToolExecutionErrorData;
    }

    if (kind === 'StructuredOutput' && inSubkinds(subkind, STRUCTURED_OUTPUT_ERROR_SUBKINDS)) {
      const cause = optionalOpaque(value, 'cause');
      if (cause === INVALID) return undefined;
      return Object.freeze({ kind, subkind, message, ...optionalValue('cause', cause) }) as StructuredOutputErrorData;
    }

    if (kind === 'DocumentInput' && inSubkinds(subkind, DOCUMENT_INPUT_ERROR_SUBKINDS)) {
      const reason = ownValue(value, 'reason');
      const path = optionalString(value, 'path');
      const statusCode = optionalFiniteNumber(value, 'statusCode');
      const requestLimit = optionalDocumentRequestLimit(value);
      const cause = optionalOpaque(value, 'cause');
      const attachment = optionalString(value, 'attachment');
      if (!inSubkinds(reason, DOCUMENT_INPUT_REASONS) || path === INVALID || statusCode === INVALID || requestLimit === INVALID || cause === INVALID
        || attachment === INVALID || (attachment !== ABSENT && attachment !== 'image')) return undefined;
      return Object.freeze({
        kind, subkind, reason, message,
        ...optionalValue('path', path), ...optionalValue('statusCode', statusCode),
        ...optionalValue('requestLimit', requestLimit), ...optionalValue('cause', cause),
        ...optionalValue('attachment', attachment),
      }) as DocumentInputErrorData;
    }
    return undefined;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Recognize a locally or separately bundled RouterError without trusting error
 * names, messages, or unbranded lookalike records. The returned data is a
 * closed, frozen capture; `raw` and `cause` are carried opaquely.
 */
export function extractRouterErrorData(error: unknown): RouterErrorData | undefined {
  try {
    if (!isObject(error) || ownValue(error, ROUTER_ERROR_BRAND) !== true) return undefined;
    const data = ownValue(error, 'data');
    return captureRouterErrorData(data, new WeakSet<object>());
  } catch {
    // Revoked proxies and pathological nesting are malformed foreign input,
    // never typed router failures.
    return undefined;
  }
}

/**
 * Thrown class. Subclasses below exist so user-land `catch (e) { if (e
 * instanceof RateLimitError) ... }` keeps working without forcing users
 * through the `data.kind` switch (though that's the preferred pattern).
 */
export class RouterError extends Error {
  /** Output losses already observed when a public stream failed. */
  declare readonly responseProjectionReport?: FidelityDecision;
  /** The structured description of the failure. */
  readonly data: RouterErrorData;
  constructor(data: RouterErrorData) {
    super(data.message);
    this.name = 'RouterError';
    Object.defineProperty(this, ROUTER_ERROR_BRAND, {
      value: true, enumerable: false, writable: false, configurable: false,
    });
    this.data = data;
  }
}

/** A failure reported by an upstream provider. */
export class ProviderError extends RouterError {
  /** The structured description of the provider failure. */
  declare readonly data: ProviderErrorData;
  constructor(data: ProviderErrorData) {
    super(data);
    this.name = 'ProviderError';
  }
}

/** The provider rejected the credentials or the caller's permission. */
export class AuthenticationError extends ProviderError {
  constructor(data: ProviderErrorData) {
    super(data);
    this.name = 'AuthenticationError';
  }
}

/** The provider rate limited the request. */
export class RateLimitError extends ProviderError {
  constructor(data: ProviderErrorData) {
    super(data);
    this.name = 'RateLimitError';
  }
}

/** The request exceeded the model's context window. */
export class ContextWindowExceededError extends ProviderError {
  constructor(data: ProviderErrorData) {
    super(data);
    this.name = 'ContextWindowExceededError';
  }
}

/** The provider failed or was unavailable. */
export class ServerError extends ProviderError {
  constructor(data: ProviderErrorData) {
    super(data);
    this.name = 'ServerError';
  }
}

/** The provider rejected the request as invalid, or blocked it on content or safety grounds. */
export class BadRequestError extends ProviderError {
  constructor(data: ProviderErrorData) {
    super(data);
    this.name = 'BadRequestError';
  }
}

/** The provider could not be reached or the exchange did not finish. */
export class NetworkError extends RouterError {
  /** The structured description of the network failure. */
  declare readonly data: NetworkErrorData;
  constructor(data: NetworkErrorData) {
    super(data);
    this.name = 'NetworkError';
  }
}

/** Every route failed. */
export class AllRoutesFailedError extends RouterError {
  /** The structured description, including each attempt. */
  declare readonly data: AllRoutesFailedErrorData;
  constructor(data: AllRoutesFailedErrorData) {
    super(data);
    this.name = 'AllRoutesFailedError';
  }
}

/** The router, a route or a provider is misconfigured or misused. */
export class ConfigurationError extends RouterError {
  /** The structured description of the configuration failure. */
  declare readonly data: ConfigurationErrorData;
  constructor(data: ConfigurationErrorData) {
    super(data);
    this.name = 'ConfigurationError';
  }
}

/** A tool call could not be run or had invalid arguments. */
export class ToolExecutionError extends RouterError {
  /** The structured description of the tool failure. */
  declare readonly data: ToolExecutionErrorData;
  constructor(data: ToolExecutionErrorData) {
    super(data);
    this.name = 'ToolExecutionError';
  }
}

/** The reply could not be turned into the requested structured value. */
export class StructuredOutputError extends RouterError {
  /** The structured description of the failure. */
  declare readonly data: StructuredOutputErrorData;
  constructor(data: StructuredOutputErrorData) {
    super(data);
    this.name = 'StructuredOutputError';
  }
}

/** A document in the request could not be read. */
export class DocumentInputError extends RouterError {
  /** The structured description of the document failure. */
  declare readonly data: DocumentInputErrorData;
  constructor(data: DocumentInputErrorData) {
    super(data);
    this.name = 'DocumentInputError';
  }
}

const DOCUMENT_PATH = /^\$(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\d{1,9}\])*$/u;
const MAX_DOCUMENT_PATH_CHARS = 128;

function requestLimitMessage(limit: DocumentRequestLimit | undefined): string | undefined {
  if (limit === undefined || !Number.isSafeInteger(limit.maximum) || limit.maximum < 0) return undefined;
  const { maximum } = limit;
  if (limit.unit === 'documents') return `this request has more than ${maximum} documents to read; at most ${maximum} are read for one request`;
  if (limit.unit === 'bytes') return `the documents in this request total more than ${maximum} bytes; at most ${maximum} bytes are read for one request`;
  return undefined;
}

/**
 * What a caller is told about a document that could not be read: our own
 * words for the reason, the document's request path and the status its URL
 * answered with. Never the URL or how the router is configured.
 */
export function documentInputPublicMessage(data: DocumentInputErrorData): string {
  const path = data.path !== undefined && data.path.length <= MAX_DOCUMENT_PATH_CHARS && DOCUMENT_PATH.test(data.path) ? data.path : undefined;
  const noun = data.attachment ?? 'document';
  const document = path === undefined ? `a ${noun} in this request` : `the ${noun} at ${path}`;
  const status = data.statusCode !== undefined && Number.isInteger(data.statusCode) && data.statusCode >= 100 && data.statusCode <= 599
    ? ` (HTTP ${data.statusCode})` : '';
  switch (data.reason) {
    case 'unreachable': return `${document} could not be fetched from its URL${status}`;
    case 'url-refused': return `${document} has a URL the router does not fetch; only public https URLs are fetched`;
    case 'too-large': return requestLimitMessage(data.requestLimit) ?? `${document} is too large to read`;
    case 'unsupported-type': return `${document} is not ${data.attachment === 'image' ? 'a PNG, JPEG, GIF or WebP image' : 'a PDF'}`;
  }
}

/** Materialize RouterErrorData into the right thrown subclass at the `chat()` boundary. */
export function materializeRouterError(data: RouterErrorData): RouterError {
  if (data.kind === 'DocumentInput') return new DocumentInputError(data);
  if (data.kind === 'Network') return new NetworkError(data);
  if (data.kind === 'Configuration') return new ConfigurationError(data);
  if (data.kind === 'AllRoutesFailed') return new AllRoutesFailedError(data);
  if (data.kind === 'ToolExecution') return new ToolExecutionError(data);
  if (data.kind === 'StructuredOutput') return new StructuredOutputError(data);
  switch (data.subkind) {
    case 'Authentication':
    case 'PermissionDenied':
      return new AuthenticationError(data);
    case 'RateLimit':
      return new RateLimitError(data);
    case 'ContextWindowExceeded':
      return new ContextWindowExceededError(data);
    case 'ServerError':
    case 'ServiceUnavailable':
      return new ServerError(data);
    case 'BadRequest':
    case 'ContentRisk':
    case 'SafetyBlocked':
      return new BadRequestError(data);
  }
}

/**
 * The client-facing message for ANY error that reaches a client-facing surface.
 *
 * WHY THIS LIVES IN CORE. This is the single source of truth for "what may a
 * caller be told about a failure". The gateway's HTTP envelope and the STREAM
 * surfaces need the identical rule: the per-dialect SSE self-framers in
 * `@tokedex/codecs` publish a terminal error frame post-first-byte, and they
 * cannot import the gateway. A fix to one copy of the rule would silently miss
 * another, so every surface imports this function.
 *
 * WHAT IT DROPS. For a `Provider` error, `data.message` is the UPSTREAM's
 * freeform prose, lifted from the provider's HTTP error body, and real providers
 * quote the credential they rejected. `AllRoutesFailed` embeds
 * `describeError(lastError)`, so it re-publishes the same prose one level up.
 * `Network` text is ours, but it can carry the upstream URL and a baseUrl may
 * embed credentials. All three are replaced by a message built ONLY from fields
 * we control: the provider name and model come from our config, the subkind is
 * our own classification.
 *
 * It also covers two cases the HTTP seam never sees, both post-first-byte:
 *
 *   1. A mid-stream `Provider` error whose message embeds a JSON parse failure.
 *      V8 quotes the first ~10 bytes of the offending input into
 *      `SyntaxError.message`, so raw upstream bytes ride out on that path.
 *      NOTE: Python's port is safe here only BY ACCIDENT — its
 *      `json.JSONDecodeError` never echoes the offending input, whereas V8's
 *      `SyntaxError` does. That parity is incidental, not designed: it is a
 *      stdlib behaviour nobody owns and it can change. Do not reason from
 *      "Python does not leak here" to "this shape is safe".
 *   2. A mid-stream `Provider` error carrying the upstream's OWN prose. An
 *      Anthropic upstream can return HTTP 200, commit the stream, and only then
 *      send an `event: error` quoting the credential it rejected; the chunk
 *      extractor and provider client preserve that text verbatim. This is the
 *      severe one: auth failures are not always pre-first-byte.
 *
 * Both are why the non-Router arm below refuses to publish arbitrary exception
 * text either.
 *
 * WHY NOT REDACT. Pattern-matching secrets out of freeform text fails open on
 * the first provider whose wording, encoding or truncation we did not predict.
 * Dropping the prose fails closed. (`redactSecret` below is a DIFFERENT, weaker
 * guarantee — exact-value removal at construction — and is hardening layered
 * under this categorical boundary, not a substitute for it.)
 *
 * WHAT SURVIVES. The caller keeps everything actionable that we control: the
 * HTTP status (at the HTTP seam), the stable `code`/subkind, the provider and
 * the model. `Configuration` messages stay VERBATIM — we author them, they name
 * env-var BINDINGS and never values, and they are what tells an operator what to
 * fix. A `Provider` error may also carry `clientSafeDetail`, a phrase the
 * provider client authored under the narrow contract documented on that field;
 * it is appended verbatim. Without it a caller could not tell a malformed SSE
 * frame from any other ServerError, and it carries no untrusted prose.
 *
 * OPT-IN UPSTREAM MESSAGE. An embedder that serves its own operator (the
 * self-host gateway, by default) may pass `{ upstreamMessage: true }` to append
 * the provider's own `error.message` from `data.upstream`. That text is still
 * upstream prose: it was scrubbed of the credentials the provider client sent
 * and bounded at construction, which is the only guarantee it carries. Embedders
 * that serve callers other than the credential owner leave it off here; the
 * gateway variants relay it only for the narrower caller-fixable class the
 * engine's `providerRequestRejection` admits (a 400/413/422 refusal). A
 * credential fault (401/403, Authentication/PermissionDenied, or the
 * `credentialFault` marker a provider client sets) never publishes
 * it even then: that is the class where providers quote keys, including
 * masked fragments and keys we did not send, which exact-value removal cannot
 * catch — and the caller cannot act on it anyway.
 */
export interface ClientSafeErrorMessageOptions {
  /** Also append the upstream's own error message, unless the failure was a credential fault. */
  readonly upstreamMessage?: boolean;
}

/** The provider refused the credential the router sent: 401/403, or the marker a provider client sets. */
export function isCredentialFault(data: ProviderErrorData): boolean {
  return data.credentialFault === true ||
    data.subkind === 'Authentication' || data.subkind === 'PermissionDenied' || data.statusCode === 401 || data.statusCode === 403;
}

/** The message to show a caller for any error; see `ClientSafeErrorMessageOptions` for the rules. */
export function clientSafeErrorMessage(err: unknown, options: ClientSafeErrorMessageOptions = {}): string {
  const data = extractRouterErrorData(err);
  if (data !== undefined) {
    if (data.kind === 'Provider') {
      // `clientSafeDetail` is authored by the provider client and free of
      // upstream bytes by construction — see its declaration. By default it is
      // the only prose that crosses, and it is what keeps a post-commit stream
      // failure diagnosable ("malformed JSON in SSE data") without
      // republishing the untrusted `message`.
      const upstreamMessage = options.upstreamMessage === true && !isCredentialFault(data) ? data.upstream?.message : undefined;
      const detail = [data.clientSafeDetail, upstreamMessage].filter((part) => part !== undefined).join(': ');
      return `upstream provider request failed: ${data.provider} returned ${data.subkind}${
        typeof data.statusCode === 'number' ? ` (HTTP ${data.statusCode})` : ''
      } for model ${data.model}${detail !== '' ? ` — ${detail}` : ''}`;
    }
    if (data.kind === 'AllRoutesFailed') {
      // `data.message` ends with `describeError(lastError)` — provider prose.
      return `all ${data.attempts.length} route attempt(s) failed`;
    }
    if (data.kind === 'Network') {
      return `upstream network failure: ${data.subkind}`;
    }
    if (data.kind === 'DocumentInput') return documentInputPublicMessage(data);
    // Configuration (and the remaining gateway-origin kinds) are authored by us.
    return data.message;
  }
  // Not a typed router error: an internal bug (a TypeError in an encoder, say).
  // Its text is neither classified nor authored for a caller, so it is dropped
  // wholesale rather than republished.
  return 'stream failed: internal error';
}

/**
 * Remove an exact secret value from provider-supplied text (layer 2).
 *
 * Providers quote the credential they rejected — OpenAI's genuine 401 reads
 * `Incorrect API key provided: sk-...`. A provider client holds the exact value
 * it just sent, so it can guarantee, structurally, that its own credential never
 * rides its own error object. That guarantee travels with the error wherever it
 * goes: logs, traces, error chains, and any future sink that does not pass
 * through the gateway's client-facing envelope.
 *
 * This is EXACT-VALUE removal, not pattern matching. It makes no attempt to
 * recognise "things that look like secrets" — that approach fails open on the
 * first format nobody predicted. It only removes a string we already hold, which
 * is why it is safe to rely on as hardening (the gateway's error envelope
 * remains the primary, categorical boundary).
 *
 * A short secret is removed only where it is the whole value: removing a
 * 3-character value from inside prose would mangle unrelated text, but a field
 * or header that equals a sent value exactly is that value.
 */
export function redactSecret(text: string, secret: string | undefined): string {
  if (secret === undefined || secret.trim() === '') return text;
  if (text === secret || text === secret.trim()) return '[redacted]';
  if (secret.length < REDACT_MIN_CHARS) return text;
  return text.split(secret).join('[redacted]');
}

const REDACT_MIN_CHARS = 8;

/**
 * Remove every value in `secrets` from `text` (see `redactSecret`), also in
 * its trimmed and JSON-escaped spellings. Overlapping matches are merged into
 * one `[redacted]`, so no fragment of any secret survives.
 */
export function redactSecrets(text: string, secrets: ReadonlyArray<string | undefined>): string {
  return scrubberFor(secrets)(text);
}

/**
 * A decoded JSON value with every value in `secrets` removed from its strings
 * and keys (see `redactSecrets`), including strings that are themselves JSON.
 * A value holding no secret is returned as is. When a secret survives the
 * walk, as a number say, the whole value is withheld behind a placeholder.
 */
export function redactSecretsInValue(value: unknown, secrets: ReadonlyArray<string | undefined>): unknown {
  const scrub = scrubberFor(secrets);
  const walked = scrubbedValue(value, scrub);
  const result = walked.changed ? walked.value : value;
  const serialized = JSON.stringify(result);
  return serialized === undefined || scrub(serialized) === serialized ? result : REDACTED_VALUE;
}

// Anything assembling captured native events must treat a string element as a withheld event, never as upstream data.
const REDACTED_VALUE = '[redacted: secret outside a string]';

/**
 * A provider failure with every value in `secrets` removed from each field a
 * caller or operator can read (see `redactSecrets`): `message`, the upstream's
 * own `providerCode`, `providerType` and `requestId`, `clientSafeDetail`, the
 * `upstream` capture and `raw`. An upstream can echo the credential it was
 * sent in any of them, so a provider client builds every error that lifts
 * upstream data through this. Values holding no secret, such as the
 * provider's own error codes, are kept as they are.
 */
export function redactSecretsInProviderError(data: ProviderErrorData, secrets: ReadonlyArray<string | undefined>): ProviderErrorData {
  const scrub = scrubberFor(secrets);
  const { upstream } = data;
  return {
    ...data,
    message: scrub(data.message),
    ...(data.providerCode === undefined ? {} : { providerCode: scrub(data.providerCode) }),
    ...(data.providerType === undefined ? {} : { providerType: scrub(data.providerType) }),
    ...(data.requestId === undefined ? {} : { requestId: scrub(data.requestId) }),
    ...(data.clientSafeDetail === undefined ? {} : { clientSafeDetail: scrub(data.clientSafeDetail) }),
    ...(upstream === undefined ? {} : {
      upstream: {
        ...upstream,
        body: scrub(upstream.body),
        ...(upstream.message === undefined ? {} : { message: scrub(upstream.message) }),
      },
    }),
    ...(data.raw === undefined ? {} : { raw: redactSecretsInValue(data.raw, secrets) }),
  };
}

/**
 * A canonical response with every value in `secrets` removed from the parts
 * that carry the upstream's own diagnostics: its `error`, its
 * `incompleteDetails`, its `termination` (which holds the native finish
 * reason), its extensions and the upstream's own response id. Model output is
 * left alone.
 */
export function redactSecretsInCanonicalResponse(response: CanonicalResponse, secrets: ReadonlyArray<string | undefined>): CanonicalResponse {
  const scrub = scrubberFor(secrets);
  const { termination } = response;
  return {
    ...response,
    ...(response.providerResponseId == null ? {} : { providerResponseId: scrub(response.providerResponseId) }),
    ...(response.error == null ? {} : { error: scrubbedResponseError(response.error, secrets) }),
    ...(response.incompleteDetails == null ? {} : { incompleteDetails: scrubbedJsonObject(response.incompleteDetails, secrets) }),
    ...(termination == null ? {} : {
      termination: {
        ...termination,
        ...(termination.nativeReason == null ? {} : { nativeReason: scrub(termination.nativeReason) }),
        ...(termination.stopSequence == null ? {} : { stopSequence: scrub(termination.stopSequence) }),
        ...(termination.details === undefined ? {} : { details: scrubbedJsonObject(termination.details, secrets) }),
        ...scrubbedExtensions(termination, secrets),
      },
    }),
    ...scrubbedExtensions(response, secrets),
  };
}

// Typed canonical objects keep their schema keys whatever a credential spells:
// only their string values and their dynamic JSON are scrubbed, so a
// credential equal to a field name cannot remove a required field.
function scrubbedResponseError(error: ResponseError, secrets: ReadonlyArray<string | undefined>): ResponseError {
  const scrub = scrubberFor(secrets);
  return {
    ...error,
    code: scrub(error.code),
    message: scrub(error.message),
    ...(error.param == null ? {} : { param: scrub(error.param) }),
    ...scrubbedExtensions(error, secrets),
  };
}

// A dialect-keyed extensions map keeps its dialect keys; each dialect's wire
// fields are dynamic JSON, scrubbed keys and values alike.
function scrubbedExtensions(node: CanonicalNode, secrets: ReadonlyArray<string | undefined>): Pick<CanonicalNode, 'extensions'> {
  if (node.extensions === undefined) return {};
  return { extensions: Object.fromEntries(Object.entries(node.extensions).map(([dialect, fields]) => [dialect, scrubbedJsonObject(fields, secrets)])) };
}

// Dynamic JSON scrubbed of every secret. A secret that survives outside a
// string, as a number say, empties the object rather than changing its type.
function scrubbedJsonObject<V extends JsonObject>(value: V, secrets: ReadonlyArray<string | undefined>): V {
  const scrubbed = redactSecretsInValue(value, secrets);
  return (typeof scrubbed === 'object' && scrubbed !== null ? scrubbed : {}) as V;
}

/** A decoded invocation whose responses are scrubbed as `redactSecretsInCanonicalResponse` describes. */
export function redactSecretsInInvocation(result: ModelInvocationResult, secrets: ReadonlyArray<string | undefined>): ModelInvocationResult {
  const invocation = result.invocation;
  return {
    ...result,
    ...(invocation?.providerInvocationId == null ? {} : { invocation: { ...invocation, providerInvocationId: scrubberFor(secrets)(invocation.providerInvocationId) } }),
    responses: result.responses.map((response) => redactSecretsInCanonicalResponse(response, secrets)),
  };
}

/**
 * A stream event with every value in `secrets` removed from the upstream
 * diagnostics it carries: an `error` event's error, an opaque provider event's
 * type and data, a lifecycle event's response (see `redactSecretsInCanonicalResponse`)
 * and the invocation terminal's result. Every other event is returned as is.
 */
export function redactSecretsInStreamEvent(event: ModelStreamEvent, secrets: ReadonlyArray<string | undefined>): ModelStreamEvent {
  if (event.event.type === 'invocation.completed') {
    return { ...event, event: { ...event.event, result: redactSecretsInInvocation(event.event.result, secrets) } };
  }
  const candidate = event as Extract<ModelStreamEvent, { readonly responseIndex: number }>;
  const inner = candidate.event;
  switch (inner.type) {
    case 'error':
      return { ...candidate, event: { ...inner, error: scrubbedResponseError(inner.error, secrets) } };
    case 'opaque':
      return { ...candidate, event: { ...inner, nativeType: scrubberFor(secrets)(inner.nativeType), data: scrubbedJsonObject(inner.data, secrets) } };
    case 'response.created':
    case 'response.queued':
    case 'response.in_progress':
    case 'response.completed':
    case 'response.incomplete':
    case 'response.failed':
      return { ...candidate, event: { ...inner, response: redactSecretsInCanonicalResponse(inner.response, secrets) } };
    default:
      return event;
  }
}

/**
 * Capture an upstream HTTP error response for `ProviderErrorData.upstream`.
 *
 * Every value in `secrets` — the credential and any configured header values
 * the provider client sent — is removed (see `redactSecrets`) BEFORE
 * truncation, so a cut can never leave a partial credential behind. The raw
 * text is scrubbed first. A JSON body is then decoded and every string and
 * key scrubbed, including strings that are themselves JSON, so no escape
 * spelling (`\/`, `\uXXXX`) can hide a secret; only when that finds something
 * is the body re-serialized, otherwise the scrubbed text is kept as sent. A
 * body that needs both and no longer parses after the raw scrub is withheld
 * behind a placeholder. The body's own `error.message`, when it is JSON of
 * the OpenAI, Anthropic or Google error shape, is lifted separately so an embedder
 * can publish that one field without the rest of the body. Control characters
 * in `message` become spaces.
 */
export function upstreamErrorBody(
  status: number,
  text: string,
  secrets: ReadonlyArray<string | undefined> = [],
  model?: string,
): UpstreamErrorBody {
  const scrub = scrubberFor(secrets);
  const raw = scrub(text);
  const primary = scrubbedJson(raw, scrub);
  // The raw scrub broke the JSON: re-serializing the original parse could
  // round a numeric secret back in, so a body the walk also had to change is
  // withheld.
  const fallback = primary === undefined ? scrubbedJson(text, scrub) : undefined;
  if (fallback?.changed === true) {
    return Object.freeze({ status, body: UPSTREAM_UNPARSEABLE_BODY, truncated: true as const });
  }
  const json = primary ?? fallback;
  const body = boundText(json?.changed === true ? scrub(JSON.stringify(json.value)) : raw, UPSTREAM_ERROR_BODY_MAX_CHARS);
  const parsed = json === undefined ? undefined : upstreamErrorMessage(json.value);
  const message = parsed === undefined
    ? undefined
    : boundText(scrub(parsed.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()), UPSTREAM_ERROR_MESSAGE_MAX_CHARS);
  const truncated = body.truncated || message?.truncated === true || json?.truncated === true;
  return Object.freeze({
    status,
    body: body.text,
    ...(status === 404 && model !== undefined ? { notFound: notFoundTarget(text, model) } : {}),
    ...(message !== undefined && message.text !== '' ? { message: message.text } : {}),
    ...(truncated ? { truncated: true as const } : {}),
  });
}

const UPSTREAM_UNPARSEABLE_BODY = '[redacted: unparseable after scrub]';

// Fetch trims header values, so the trimmed spelling is what an upstream can
// echo. The JSON-escaped spelling covers a secret containing `"` or `\`
// quoted inside a string that is itself JSON.
function scrubberFor(secrets: ReadonlyArray<string | undefined>): (value: string) => string {
  const spellings = new Set<string>();
  for (const secret of secrets) {
    if (secret === undefined || secret.trim() === '') continue;
    for (const plain of [secret, secret.trim()]) {
      spellings.add(plain);
      spellings.add(JSON.stringify(plain).slice(1, -1));
    }
  }
  const needles = [...spellings].filter((spelling) => spelling.length >= REDACT_MIN_CHARS);
  // A value that IS a sent secret is removed whatever the secret's length: an
  // exact match cannot shred unrelated text, so the minimum applies only to
  // substrings.
  spellings.delete('');
  return (value) => {
    if (spellings.has(value)) return '[redacted]';
    const spans: Array<readonly [number, number]> = [];
    for (const needle of needles) {
      for (let at = value.indexOf(needle); at !== -1; at = value.indexOf(needle, at + 1)) {
        spans.push([at, at + needle.length]);
      }
    }
    if (spans.length === 0) return value;
    spans.sort((a, b) => a[0] - b[0]);
    let out = '';
    let cursor = 0;
    let [start, end] = spans[0]!;
    for (const [spanStart, spanEnd] of spans) {
      if (spanStart < end) {
        end = Math.max(end, spanEnd);
        continue;
      }
      out += `${value.slice(cursor, start)}[redacted]`;
      cursor = end;
      [start, end] = [spanStart, spanEnd];
    }
    return `${out}${value.slice(cursor, start)}[redacted]${value.slice(end)}`;
  };
}

// Error bodies are shallow; deeper values are dropped so the walk and the
// re-serialization stay bounded.
const UPSTREAM_JSON_MAX_DEPTH = 32;

function scrubbedJson(
  text: string,
  scrub: (value: string) => string,
): { readonly value: unknown; readonly changed: boolean; readonly truncated: boolean } | undefined {
  const parsed = parseJson(text);
  return parsed === undefined ? undefined : scrubbedValue(parsed.value, scrub);
}

function scrubbedValue(
  root: unknown,
  scrub: (value: string) => string,
): { readonly value: unknown; readonly changed: boolean; readonly truncated: boolean } {
  let changed = false;
  let truncated = false;
  const scrubString = (value: string, depth: number): string => {
    const scrubbed = scrub(value);
    if (scrubbed !== value) changed = true;
    const nested = /^\s*[[{]/.test(scrubbed) ? parseJson(scrubbed) : undefined;
    if (nested === undefined || nested.value === null || typeof nested.value !== 'object') return scrubbed;
    const before = changed;
    changed = false;
    const walked = walk(nested.value, depth + 1);
    const nestedChanged = changed;
    changed = before || nestedChanged;
    return nestedChanged ? scrub(JSON.stringify(walked)) : scrubbed;
  };
  const walk = (value: unknown, depth: number): unknown => {
    if (typeof value === 'string') return scrubString(value, depth);
    // A number that spells a sent secret is replaced. One that only contains a
    // long secret is caught by the serialized check after the walk.
    if (typeof value === 'number' && scrub(JSON.stringify(value)) === '[redacted]') {
      changed = true;
      return '[redacted]';
    }
    if (value === null || typeof value !== 'object') return value;
    if (depth >= UPSTREAM_JSON_MAX_DEPTH) {
      changed = true;
      truncated = true;
      return '[truncated]';
    }
    if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1));
    // `fromEntries` defines own properties, so a `__proto__` key stays data.
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrubString(key, depth), walk(item, depth + 1)]));
  };
  const value = walk(root, 0);
  return { value, changed, truncated };
}

function parseJson(text: string): { readonly value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

function upstreamErrorMessage(parsed: unknown): string | undefined {
  if (!isObject(parsed) || !('error' in parsed)) return undefined;
  const error = parsed.error;
  if (!isObject(error) || !('message' in error)) return undefined;
  return typeof error.message === 'string' ? error.message : undefined;
}

function boundText(text: string, maximum: number): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maximum) return { text, truncated: false };
  let end = maximum;
  // Never split a surrogate pair.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}
