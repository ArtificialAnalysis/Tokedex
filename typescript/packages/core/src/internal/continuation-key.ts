import type { ContinuationLookupKey } from '../ir/continuation-types.js';

/**
 * The canonical encoding of a continuation lookup key. It decides lease
 * de-duplication, conflict detection and `consume()` matching, so a second
 * definition would not be a type error - it would silently produce leases that
 * are written but never resolved. Lives under `internal/` because
 * `ir/continuation.ts` is re-exported from `@tokedex/core/ir`.
 */
export function continuationKeyId(key: ContinuationLookupKey): string {
  return key.type === 'tool_call'
    ? `tool_call\u0000${key.callId}`
    : `provider_handle\u0000${key.provider}\u0000${key.handle}`;
}
