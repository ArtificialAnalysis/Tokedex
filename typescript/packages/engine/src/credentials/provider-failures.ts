import { type RouterErrorData, extractRouterErrorData, RouterError, isCredentialFault, type ProviderErrorData } from '@tokedex/core';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import type { CompiledDeployment } from '@tokedex/provider-configuration';
import type { CompiledFailureClass, ModelGroupFailureClass } from '../contracts/failure-classes.js';
import { isProviderAccountRefusal, canFailOver404, matchesMissingModel } from '../contracts/errors.js';
import { PublicError } from '../contracts/public-errors.js';

export function routerErrorData(error: unknown): RouterErrorData | undefined {
  return extractRouterErrorData(error);
}

export function compiledFailure(error: unknown, request: CanonicalResponseRequest, deployment?: CompiledDeployment): CompiledFailureClass | undefined {
  const data = routerErrorData(error);
  if (data === undefined) return undefined;
  if (data.kind === 'AllRoutesFailed') {
    const last = data.attempts.at(-1)?.error;
    return last === undefined ? undefined : compiledFailure(new RouterError(last), request, deployment);
  }
  if (data.kind === 'Network') {
    if (data.subkind === 'Abort') return undefined;
    return data.subkind === 'Timeout' ? 'timeout' : 'transport-error';
  }
  if (data.kind !== 'Provider' || data.invalidResponse === true) return undefined;
  if (data.subkind === 'RateLimit') return 'rate-limited';
  if (data.subkind === 'ServerError' || data.subkind === 'ServiceUnavailable') return 'provider-unavailable';
  if (isCredentialFault(data) || isProviderAccountRefusal(data) || canFailOver404(data, request, deployment?.providerId === 'operator')) return 'provider-unavailable';
  return undefined;
}

export function declaredModelFailure(error: unknown, request: CanonicalResponseRequest, api: string | undefined): unknown {
  if (api === undefined) return error;
  const failure = routerErrorData(error);
  const data = failure?.kind === 'AllRoutesFailed' ? failure.attempts.at(-1)?.error : failure;
  if (data?.kind !== 'Provider' || (data.providerCode !== 'model_not_found' && !matchesMissingModel(data, request))) return error;
  return new PublicError('model_not_found', `The provider refused this model on ${api}. Set protocol on the custom model or use --api to choose another API.`, { cause: error });
}

/**
 * A failure that says something about the key that sent the request: a rate
 * limit, a refused credential, or a refused account. A server error, a
 * timeout or a transport error says nothing about the key. A malformed
 * response is left to the caller's failure-class test, which gives it none.
 */
export function keyScopedFailure(error: unknown): boolean {
  const data = routerErrorData(error);
  return data?.kind === 'Provider' && (data.subkind === 'RateLimit' || isCredentialFault(data) || isProviderAccountRefusal(data));
}

/**
 * The failure class a key move is gated on. The credential-fault marker wins
 * over the provider client's own class, so a marked rate limit is a refused
 * credential here. Every other decision reads `compiledFailure`.
 */
export function keyMoveFailure(error: unknown, request: CanonicalResponseRequest): CompiledFailureClass | undefined {
  const data = routerErrorData(error);
  return data?.kind === 'Provider' && data.credentialFault === true && data.invalidResponse !== true ? 'provider-unavailable' : compiledFailure(error, request);
}

// The OpenAI client deliberately never lifts `error.code` into public error
// data, so the code is read here from the captured upstream body instead.
function upstreamErrorCode(data: ProviderErrorData): unknown {
  if (data.upstream === undefined || data.upstream.truncated === true) return undefined;
  try {
    const body: unknown = JSON.parse(data.upstream.body);
    const error = body !== null && typeof body === 'object' ? (body as { readonly error?: unknown }).error : undefined;
    return error !== null && typeof error === 'object' ? (error as { readonly code?: unknown }).code : undefined;
  } catch {
    return undefined;
  }
}

// A context-length refusal is a ModelGroup failure class only on an HTTP 400
// that carries the provider's own exact signal, looked up by the trusted
// implementation that sent the attempt. Any other implementation, a generic
// 400 and every locally raised error stay terminal.
const CONTEXT_LENGTH_REFUSALS: Readonly<Record<string, (data: ProviderErrorData) => boolean>> = Object.freeze({
  'openai.direct': (data) => upstreamErrorCode(data) === 'context_length_exceeded',
  'anthropic.direct': (data) => data.providerType === 'invalid_request_error'
    && /^prompt is too long\b/u.test(data.upstream?.message ?? ''),
  'google.direct': (data) => data.providerType === 'INVALID_ARGUMENT'
    && /^The input token count \(\d+\) exceeds the maximum number of tokens allowed \(\d+\)\.?$/u.test(data.upstream?.message ?? ''),
});

function contextLengthRefusal(error: unknown, deployment: CompiledDeployment | undefined): boolean {
  if (deployment === undefined || !Object.hasOwn(CONTEXT_LENGTH_REFUSALS, deployment.trustedImplementationId)) return false;
  const data = routerErrorData(error);
  const provider = data?.kind === 'AllRoutesFailed' ? data.attempts.at(-1)?.error : data;
  return provider?.kind === 'Provider'
    && provider.statusCode === 400
    && provider.upstream !== undefined
    && provider.invalidResponse !== true
    && CONTEXT_LENGTH_REFUSALS[deployment.trustedImplementationId]!(provider);
}

export function modelGroupFailure(error: unknown, request: CanonicalResponseRequest, deployment: CompiledDeployment | undefined): ModelGroupFailureClass | undefined {
  return compiledFailure(error, request, deployment) ?? (contextLengthRefusal(error, deployment) ? 'context-length-exceeded' : undefined);
}
