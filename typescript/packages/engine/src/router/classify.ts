// The SDK direct-route fallback policy reads typed core error data, never
// provider prose. ContentRisk and SafetyBlocked share a BadRequestError class,
// so their subkind supplies the distinction. Gateways use reviewed
// failure-class routing from their installed authority.

import { RouterError, type RouterErrorData } from '@tokedex/core';

// The fallback class a failure routes to:
// - 'content'  → content-policy: TERMINAL by default (a sibling deployment will
//                block the same prompt).
// - 'context'  → context-window: failover-eligible.
// - 'generic'  → everything else: ordinary cross-deployment failover.
export type FallbackClass = 'content' | 'context' | 'generic';

function dataContainsAbort(data: RouterErrorData): boolean {
  if (data.kind === 'Network') return data.subkind === 'Abort';
  if (data.kind === 'AllRoutesFailed') return data.attempts.some((attempt) => dataContainsAbort(attempt.error));
  return false;
}

function dataContainsInvalidProviderResponse(data: RouterErrorData): boolean {
  if (data.kind === 'Provider') return data.invalidResponse === true;
  if (data.kind === 'AllRoutesFailed') {
    return data.attempts.some((attempt) => dataContainsInvalidProviderResponse(attempt.error));
  }
  return false;
}

// A request document that could not be read is the caller's to fix: every
// sibling deployment would be sent, or would fetch, the same document.
function dataContainsDocumentInput(data: RouterErrorData): boolean {
  if (data.kind === 'DocumentInput') return true;
  if (data.kind === 'AllRoutesFailed') return data.attempts.some((attempt) => dataContainsDocumentInput(attempt.error));
  return false;
}

// Client cancellation is terminal routing state. Accept both materialized
// errors and lifecycle error data so the executor and the model chain share
// one predicate.
export function isAbortError(err: unknown): boolean {
  if (err instanceof RouterError) return dataContainsAbort(err.data);
  if (typeof err === 'object' && err !== null) {
    const data = err as { readonly kind?: unknown; readonly subkind?: unknown; readonly attempts?: unknown };
    if (data.kind === 'Network') return data.subkind === 'Abort';
    if (data.kind === 'AllRoutesFailed' && Array.isArray(data.attempts)) {
      return data.attempts.some(
        (attempt) =>
          typeof attempt === 'object' && attempt !== null && 'error' in attempt && isAbortError(attempt.error)
      );
    }
  }
  return err instanceof Error && err.name === 'AbortError';
}

// Classify lifecycle error data for the SDK's direct-route failover policy.
export function classifyErrorData(data: RouterErrorData): FallbackClass {
  if (data.kind === 'Provider') {
    switch (data.subkind) {
      case 'ContentRisk':
      case 'SafetyBlocked':
        return 'content';
      case 'ContextWindowExceeded':
        return 'context';
      default:
        return 'generic';
    }
  }
  return 'generic';
}

export function shouldFailoverData(data: RouterErrorData): boolean {
  return !dataContainsAbort(data) && !dataContainsInvalidProviderResponse(data) && !dataContainsDocumentInput(data)
    && classifyErrorData(data) !== 'content';
}
