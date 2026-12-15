import type { WireExtensions } from '@tokedex/core/ir';

/** The provider's search total for this invocation, independent of the number of output items. */
export function webSearchUsage(count: unknown): WireExtensions | undefined {
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
    ? { 'tokedex.usage': { web_search: count } }
    : undefined;
}
