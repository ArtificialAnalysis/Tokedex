import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import type { OpenAiChatHostConventions } from './host-conventions.js';

/** The key a host with a cache-key header is sent, whatever else the hint holds. */
export function promptCacheHeaderKey(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions): string | undefined {
  const key = request.promptCache?.key;
  return conventions.promptCacheKeyHeader !== undefined && typeof key === 'string' ? key : undefined;
}

// Only the key has a carrier on these hosts, so a hint holding anything
// else, an option this router does not know included, is still treated as a
// whole.
export function promptCacheKeyCarried(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions): boolean {
  return (conventions.promptCacheKeyHeader !== undefined || conventions.promptCacheKeyBody === true)
    && typeof request.promptCache?.key === 'string'
    && Object.entries(request.promptCache ?? {}).every(([member, value]) => member === 'key' || value == null);
}

export function promptCacheBodyCarried(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions): boolean {
  return conventions.openAiRequestOptions === true
    && Object.entries(request.promptCache ?? {}).every(([member, value]) => member === 'key' || member === 'retention' || value == null);
}
