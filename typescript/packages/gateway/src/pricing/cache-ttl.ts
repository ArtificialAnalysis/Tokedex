import type { PricedUsage } from '@tokedex/provider-configuration/pricing';

const LONG_TTL_SECONDS = 3600;

/** `5m`, `1h`, `300s`; a breakpoint that names no TTL is the provider's default (five minutes). */
function ttlSeconds(ttl: unknown): number {
  if (typeof ttl !== 'string') return 300;
  const match = /^(\d{1,7})(s|m|h)$/.exec(ttl);
  if (match === null) return LONG_TTL_SECONDS;
  const amount = Number(match[1]);
  return match[2] === 'h' ? amount * 3600 : match[2] === 'm' ? amount * 60 : amount;
}

/**
 * The longest TTL, in seconds, of any prompt-cache breakpoint a dispatched
 * request placed; undefined when it placed none. Iterative, so no depth a
 * caller sends can exhaust the stack.
 */
export function requestedCacheTtlSeconds(request: unknown): number | undefined {
  let longest: number | undefined;
  const pending: unknown[] = [request];
  while (pending.length > 0) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      for (const item of value) pending.push(item);
    } else if (typeof value === 'object' && value !== null && !(value instanceof Uint8Array)) {
      const record = value as Record<string, unknown>;
      if (record['type'] === 'prompt_cache_breakpoint') longest = Math.max(longest ?? 0, ttlSeconds(record['ttl']));
      for (const child of Object.values(record)) pending.push(child);
    }
  }
  return longest;
}

/**
 * A reported cache write no report attributes to a TTL is priced at the
 * longest TTL the attempt's request named: an hour's write costs more than
 * five minutes', and a request that named an hour may have written that.
 * The ledger and the span both price writes through this.
 */
export function withCacheTtl(usage: PricedUsage, requestedTtlSeconds: number | undefined): PricedUsage {
  const written = usage.cacheCreationInputTokens ?? 0;
  if (written <= 0 || usage.cacheCreationByTtl !== undefined || requestedTtlSeconds === undefined) return usage;
  return { ...usage, cacheCreationByTtl: [{ ttlSeconds: requestedTtlSeconds, tokens: written }] };
}
