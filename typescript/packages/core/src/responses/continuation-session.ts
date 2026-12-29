import type { ModelInvocationResult } from '../ir/response.js';
import type { ResponseContinuationOptions, ResponseContinuationSession } from './options.js';
import { ConfigurationError, type RouterErrorData, extractRouterErrorData, materializeRouterError } from '../errors.js';
import { networkErrorSubkind } from '../provider-utils/network-error.js';
import type { Route } from '../router.js';
import { admittedProviderFailure } from './attempt.js';

/** Whether every response completed, so a session may commit the turn. */
export function sessionReadyResult(result: ModelInvocationResult): boolean {
  return result.responses.length > 0 && result.responses.every((response) => response.status === 'completed' && response.termination?.reason !== 'error' && response.termination?.reason !== 'cancelled');
}

/** Whether the caller received a usable answer, complete or cut short. */
export function unleasedResultServed(result: ModelInvocationResult): boolean {
  return result.responses.length > 0 && result.responses.every((response) =>
    (response.status === 'completed' || response.status === 'incomplete')
    && response.termination?.reason !== 'error' && response.termination?.reason !== 'cancelled');
}

/** Refuses a call that names both a continuation session and a lease store: one of them owns the turn. */
export function assertContinuationOwner(options: {
  readonly continuation?: ResponseContinuationOptions;
  readonly continuationSession?: ResponseContinuationSession;
}): void {
  if (options.continuation !== undefined && options.continuationSession !== undefined) {
    throw new ConfigurationError({ kind: "Configuration", subkind: "InvalidConfig", message: "continuation session and ordinary lease writer cannot be combined" });
  }
}

/** A continuation session's own failure, as router error data. */
export function sessionErrorData(error: unknown): RouterErrorData {
  const data = extractRouterErrorData(error) ?? { kind: "Configuration", subkind: "InvalidConfig", message: "trusted continuation session refused output" };
  return admittedProviderFailure(data, undefined);
}

/** The error for a call cancelled during continuation staging. */
export function stagingCancelled(route: Route, signal: AbortSignal): Error {
  return materializeRouterError({
    kind: "Network",
    subkind: networkErrorSubkind(signal.reason, signal),
    provider: route.provider.name,
    model: route.model,
    message: "Continuation staging was cancelled.",
  });
}
