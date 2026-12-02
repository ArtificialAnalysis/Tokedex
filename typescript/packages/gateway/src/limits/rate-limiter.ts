// Requests-per-minute token buckets, in memory per replica.
//
// A bucket holds `burst ?? perMinute` tokens and refills at `perMinute` a
// minute. A request takes one token from every bucket that applies to it, or
// none: a refusal from one bucket never drains another. Buckets belong to the
// gate, which the runtime composes once, so a configuration rebuild or a
// budget edit never refills them. Fleet-wide limits (a shared bucket in Redis)
// are not built yet: the limit is per replica, and the features endpoint says
// so.

import type { RateLimitRule } from '../auth/access-types.js';

export interface RateBucketState {
  readonly scope: RateLimitRule['scope'];
  readonly limit: number;
  readonly remaining: number;
  /** Until the bucket is full again. */
  readonly resetMs: number;
}

export interface RateDecision {
  readonly allowed: boolean;
  /** Until every refusing bucket holds a token; 0 when allowed. */
  readonly retryAfterMs: number;
  /** The bucket with the fewest tokens left after this request (or the refusing one). */
  readonly tightest: RateBucketState | undefined;
}

export interface RateLimiter {
  take(rules: readonly RateLimitRule[], nowMs: number): RateDecision;
  /** What the rules' buckets hold now, without taking anything. */
  peek(rules: readonly RateLimitRule[], nowMs: number): readonly RateBucketState[];
  /** Gives back the token an allowed `take` of the same rules took, for a request refused after it. */
  refund(rules: readonly RateLimitRule[], nowMs: number): void;
}

interface Bucket {
  tokens: number;
  at: number;
}

const MINUTE_MS = 60_000;
/** Buckets full and untouched this long are forgotten, which keeps memory bounded by active keys. */
const IDLE_EVICT_MS = 60_000;
const SWEEP_EVERY = 1_024;

function capacity(rule: RateLimitRule): number {
  return Math.max(1, Math.floor(rule.burst ?? rule.perMinute));
}

function bucketId(rule: RateLimitRule): string {
  return `${rule.scope.kind}:${rule.scope.id}:${rule.perMinute}:${capacity(rule)}`;
}

export function createRateLimiter(): RateLimiter {
  const buckets = new Map<string, Bucket>();
  let takes = 0;

  function refilled(rule: RateLimitRule, nowMs: number): { readonly id: string; readonly tokens: number } {
    const id = bucketId(rule);
    const bucket = buckets.get(id);
    const cap = capacity(rule);
    if (bucket === undefined) return { id, tokens: cap };
    const rate = rule.perMinute / MINUTE_MS;
    return { id, tokens: Math.min(cap, bucket.tokens + Math.max(0, nowMs - bucket.at) * rate) };
  }

  function state(rule: RateLimitRule, tokens: number): RateBucketState {
    const cap = capacity(rule);
    const rate = rule.perMinute / MINUTE_MS;
    return { scope: rule.scope, limit: rule.perMinute, remaining: Math.max(0, Math.floor(tokens)), resetMs: rate <= 0 ? 0 : Math.ceil((cap - tokens) / rate) };
  }

  function sweep(nowMs: number): void {
    for (const [id, bucket] of buckets) {
      const perMinute = Number(id.split(':').at(-2));
      const cap = Number(id.split(':').at(-1));
      if (nowMs - bucket.at >= IDLE_EVICT_MS && bucket.tokens + (nowMs - bucket.at) * (perMinute / MINUTE_MS) >= cap) buckets.delete(id);
    }
  }

  return {
    take(rules, nowMs) {
      const valid = rules.filter((rule) => Number.isFinite(rule.perMinute) && rule.perMinute > 0);
      if (valid.length === 0) return { allowed: true, retryAfterMs: 0, tightest: undefined };
      takes += 1;
      if (takes % SWEEP_EVERY === 0) sweep(nowMs);
      const current = valid.map((rule) => ({ rule, ...refilled(rule, nowMs) }));
      const refusing = current.filter((entry) => entry.tokens < 1);
      if (refusing.length > 0) {
        // The refusal names the bucket that sets its wait, the longest.
        const waits = refusing.map((entry) => ({ entry, waitMs: Math.ceil((1 - entry.tokens) / (entry.rule.perMinute / MINUTE_MS)) }));
        const worst = waits.reduce((longest, next) => (next.waitMs > longest.waitMs ? next : longest));
        return { allowed: false, retryAfterMs: Math.max(1, worst.waitMs), tightest: state(worst.entry.rule, worst.entry.tokens) };
      }
      let tightest: RateBucketState | undefined;
      for (const entry of current) {
        const left = entry.tokens - 1;
        buckets.set(entry.id, { tokens: left, at: nowMs });
        const view = state(entry.rule, left);
        if (tightest === undefined || view.remaining < tightest.remaining) tightest = view;
      }
      return { allowed: true, retryAfterMs: 0, tightest };
    },
    peek(rules, nowMs) {
      return rules.filter((rule) => rule.perMinute > 0).map((rule) => state(rule, refilled(rule, nowMs).tokens));
    },
    refund(rules, nowMs) {
      // Each bucket once, as `take` takes from each once however often a rule repeats.
      const given = new Set<string>();
      for (const rule of rules) {
        if (!Number.isFinite(rule.perMinute) || rule.perMinute <= 0) continue;
        const { id, tokens } = refilled(rule, nowMs);
        if (given.has(id)) continue;
        given.add(id);
        buckets.set(id, { tokens: Math.min(capacity(rule), tokens + 1), at: nowMs });
      }
    },
  };
}
