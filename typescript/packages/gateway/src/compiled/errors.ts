import { extractRouterErrorData, type UpstreamErrorBody } from '@tokedex/core';
import { BACKGROUND_EXECUTION_REFUSAL, CompiledProviderConfinementError, PUBLIC_ERRORS, publicDecision, publicErrorFor, representativeFailureAttempt, type PublicErrorCode } from '@tokedex/engine';
import { INFERENCE_KEY_DENIAL_MESSAGES, InferenceKeyDeniedError } from '../auth/access-types.js';
import { MASTER_KEY_ON_V1_REFUSAL, MasterKeyOnInferenceError } from '../auth/authenticate.js';
import { LimitRefusal, limitDetailWire } from '../limits/port.js';
import { boundedRequestErrorDetail, requestBodyTooLargeRefusal } from '@tokedex/engine';
import { RequestBodyTooLargeError } from '../config/request-body-limit.js';
import { createHash } from 'node:crypto';

/** A failure as the compiled gateway answers it, before a dialect renders it. */
export interface CompiledPublicError {
  readonly status: number;
  /** Always a registry code; the registry also gives its status and dialect types. */
  readonly code: PublicErrorCode;
  readonly message: string;
  /** The request field the provider named when it refused the request; OpenAI-shaped bodies carry it as `param`. */
  readonly param?: string;
  /**
   * Present exactly when the limits gate refused: the scope kind, window and
   * reset each dialect carries (empty when there is nothing to say).
   */
  readonly limit?: Readonly<Record<string, string | number | null>>;
  /** Present exactly for `provider_not_served`: the providers that can serve the request for this caller. */
  readonly providers?: readonly string[];
  /** Response headers the refusal needs (`x-should-retry`, `retry-after`). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Whole seconds for a Retry-After header, from the provider's own retry hint. */
  readonly retryAfter?: string;
}

export function compiledOpenAiErrorType(error: CompiledPublicError): (typeof PUBLIC_ERRORS)[PublicErrorCode]['openAiType'] {
  return PUBLIC_ERRORS[error.code].openAiType;
}

/** The OpenAI error envelope Chat and Responses share. */
export function compiledOpenAiErrorBody(error: CompiledPublicError): { readonly error: { readonly code: CompiledPublicError['code']; readonly message: string; readonly type: ReturnType<typeof compiledOpenAiErrorType>; readonly param?: string; readonly limit?: Readonly<Record<string, string | number | null>>; readonly providers?: readonly string[] } } {
  return {
    error: {
      code: error.code,
      message: error.message,
      type: compiledOpenAiErrorType(error),
      ...(error.param === undefined ? {} : { param: error.param }),
      ...(error.limit === undefined || Object.keys(error.limit).length === 0 ? {} : { limit: error.limit }),
      ...(error.providers === undefined ? {} : { providers: error.providers }),
    },
  };
}

export function compiledAnthropicErrorType(error: CompiledPublicError): (typeof PUBLIC_ERRORS)[PublicErrorCode]['anthropicType'] {
  return PUBLIC_ERRORS[error.code].anthropicType;
}

type CompiledInputErrorCode = 'InvalidBody' | 'InvalidJson' | 'MissingModel' | 'ModelNotAvailable' | 'InvalidTaskType' | 'UnsupportedTaskType' | 'BackgroundExecution';

/** Gateway-authored ingress failures retain a closed discriminator, never arbitrary prose. */
export class CompiledInputError extends Error {
  readonly code: CompiledInputErrorCode;
  /** A decoder's own refusal naming the request path it could not parse. */
  readonly detail?: string;

  constructor(code: CompiledInputErrorCode, detail?: string) {
    super(code);
    this.name = 'CompiledInputError';
    this.code = code;
    const bounded = detail === undefined ? undefined : boundedRequestErrorDetail(detail);
    if (bounded !== undefined) this.detail = bounded;
  }
}

/**
 * Where a failure the public vocabulary calls `internal_error` was thrown, for
 * operators only. It never carries the error's message or any request text.
 */
export interface CompiledErrorCause {
  /** The thrown value's constructor name. */
  readonly causeClass: string;
  /**
   * The first in-repo stack frame as `file:function`, without directory or
   * line. The production bundle is one file, so there only the function
   * name tells frames apart.
   */
  readonly check: string;
  /** A hash of the class and the first three in-repo frames, so a release's repeats group together. */
  readonly fingerprint: string;
}

const STACK_FRAME = /^\s*at (?:async )?(?:(.+?) \()?((?:file:\/\/)?\/[^()]+?):\d+:\d+\)?$/u;
const SOURCE_FILE = /([\w.-]+)\.(?:[cm]?[jt]s|tsx)$/u;
const SAFE_NAME = /^[\w$.<> -]{1,80}$/u;

export function compiledErrorCause(error: unknown): CompiledErrorCause {
  const causeClass = errorClassName(error);
  const frames = inRepoFrames(error);
  return {
    causeClass,
    check: frames[0] ?? 'unknown',
    fingerprint: createHash('sha256').update([causeClass, ...frames.slice(0, 3)].join('\n')).digest('hex').slice(0, 16),
  };
}

function errorClassName(error: unknown): string {
  if (typeof error !== 'object' || error === null) return typeof error;
  try {
    const name: unknown = (error as { constructor?: { name?: unknown } }).constructor?.name;
    return typeof name === 'string' && SAFE_NAME.test(name) ? name : 'unknown';
  } catch {
    return 'unknown';
  }
}

function inRepoFrames(error: unknown): string[] {
  // Logging a failure must not throw, even for an error whose getters do.
  try {
    return stackFrames(error);
  } catch {
    return [];
  }
}

function stackFrames(error: unknown): string[] {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return [];
  // The stack starts with the message, whose lines may look like frames. A
  // header that is not the message now, as after a changed message or a
  // rewritten stack, could be anyone's text, so it yields no frames; so does
  // anything after the first line that is not a frame, such as an appended cause.
  const header = String(error);
  if (!error.stack.startsWith(`${header}\n`)) return [];
  const lines = error.stack.slice(header.length + 1).split('\n');
  const end = lines.findIndex((line) => !/^\s*at /u.test(line));
  return (end === -1 ? lines : lines.slice(0, end)).flatMap((line) => {
    const frame = STACK_FRAME.exec(line);
    const path = frame?.[2];
    if (path === undefined || path.includes('/node_modules/')) return [];
    const file = SOURCE_FILE.exec(path)?.[1];
    if (file === undefined) return [];
    const fn = frame?.[1]?.replace(/^new /u, '').replace(/ \[as [^\]]+\]$/u, '');
    return [`${file}:${fn !== undefined && SAFE_NAME.test(fn) ? fn : '<anonymous>'}`];
  });
}

/**
 * The upstream provider's own scrubbed error body behind a failure, for the
 * operator log only. The public vocabulary below never carries it.
 */
export function compiledUpstreamErrorBody(error: unknown): UpstreamErrorBody | undefined {
  const data = extractRouterErrorData(error);
  const classified = data?.kind === 'AllRoutesFailed' ? representativeFailureAttempt(data)?.error : data;
  return classified?.kind === 'Provider' ? classified.upstream : undefined;
}

/** Internal qualification diagnostics: typed facts only, never upstream prose or identifiers. */
export interface CompiledFailureMetadata {
  readonly gatewayStatus: number;
  readonly requestId: string;
  readonly upstreamStatus?: number;
  readonly timeout?: true;
  readonly invalidResponse?: true;
  readonly capExceeded?: true;
}

export function compiledFailureMetadata(error: unknown, gatewayStatus: number, requestId: string): CompiledFailureMetadata {
  const data = extractRouterErrorData(error);
  const classified = data?.kind === 'AllRoutesFailed' ? representativeFailureAttempt(data)?.error : data;
  return { gatewayStatus, requestId,
    ...(error instanceof LimitRefusal && error.code === 'budget_exceeded' && error.detail.scopeKind === 'key' && error.detail.window === 'total' ? { capExceeded: true } : {}),
    ...(classified?.kind === 'Provider' && classified.upstream !== undefined ? { upstreamStatus: classified.upstream.status } : {}),
    ...(classified?.kind === 'Network' && classified.subkind === 'Timeout' ? { timeout: true } : {}),
    ...(classified?.kind === 'Provider' && classified.invalidResponse === true ? { invalidResponse: true } : {}) };
}

export interface CompiledPublicErrorOptions {
  /**
   * Relay the provider's own reason when it refused the request as malformed
   * (scrubbed of the credentials we sent, bounded). Only an HTTP rejection
   * carries it; see `GatewayConfig.upstreamErrorMessages`.
   */
  readonly providerReason?: boolean;
  /** The request's id, which a configuration error names so its operator can find the log line. */
  readonly requestId?: string;
}

/**
 * Closed public vocabulary: the gateway's own classes first, then the engine's
 * shared mapping. Never forwards resolver or Error prose, and forwards
 * provider prose only for a request the provider refused, when the gateway
 * opts in.
 */
export function compiledPublicError(error: unknown, options: CompiledPublicErrorOptions = {}): CompiledPublicError {
  const decided = gatewayPublicError(error) ?? publicErrorFor(error, options.providerReason === true ? { providerReason: true } : {});
  return decided.code === 'configuration_error' && options.requestId !== undefined
    ? { ...decided, message: `${decided.message} (request id ${options.requestId})` }
    : decided;
}

// These classes extend GatewayError or are the gateway's own, so they are
// mapped before the engine sees them.
function gatewayPublicError(error: unknown): CompiledPublicError | undefined {
  if (error instanceof CompiledProviderConfinementError) {
    const authorities: Readonly<Record<string, string>> = { key: 'this API key', org: 'organization policy', guardrail: 'the workspace guardrail', rules: 'workspace rules' };
    const authority = Object.hasOwn(authorities, error.source) ? authorities[error.source] : undefined;
    if (authority !== undefined) return { ...publicDecision('permission_denied', `upstream provider access is restricted by ${authority} (${error.source})`), param: 'model' };
  }
  if (error instanceof CompiledInputError) {
    switch (error.code) {
      case 'InvalidBody': return publicDecision('invalid_request', error.detail === undefined ? 'invalid request body' : `invalid request body: ${error.detail}`);
      case 'InvalidJson': return publicDecision('invalid_json');
      case 'MissingModel': return publicDecision('invalid_request', 'request model is required');
      case 'ModelNotAvailable': return publicDecision('model_not_found');
      case 'InvalidTaskType': return publicDecision('invalid_request', 'task_type must be a string');
      case 'UnsupportedTaskType': return publicDecision('invalid_request', 'task_type routing is unsupported');
      case 'BackgroundExecution': return publicDecision('invalid_request', BACKGROUND_EXECUTION_REFUSAL);
    }
  }
  if (error instanceof InferenceKeyDeniedError) return publicDecision(error.code, INFERENCE_KEY_DENIAL_MESSAGES[error.code]);
  // Its own words, which only the master key's holder can earn.
  if (error instanceof MasterKeyOnInferenceError) return publicDecision('invalid_api_key', MASTER_KEY_ON_V1_REFUSAL);
  // The gate's own words: they name a scope kind and a reset, never an owner.
  if (error instanceof LimitRefusal) return { ...publicDecision(error.code, error.message), limit: limitDetailWire(error) ?? {}, headers: error.headers };
  if (error instanceof RequestBodyTooLargeError) return publicDecision('request_too_large', requestBodyTooLargeRefusal(error.limitBytes));
  return undefined;
}
