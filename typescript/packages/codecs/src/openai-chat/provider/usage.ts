import { type ProviderProfile, type Usage, normalizeProviderUsage, ProviderUsageAccumulator, CanonicalValidationError } from '@tokedex/core/ir';
import type { OpenAiChatHostConventions } from './host-conventions.js';
import { finite as number } from '../../shared/wire.js';

export function usage(raw: unknown, profile: ProviderProfile, conventions: OpenAiChatHostConventions): Usage | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const snapshot = rawUsage(raw as Record<string, unknown>, conventions);
  if (snapshot.inputTokens === undefined || snapshot.outputTokens === undefined) return undefined;
  return normalizeProviderUsage(snapshot, profile);
}

export type RawUsage = ReturnType<typeof rawUsage>;

export function completeUsageAccumulator(profile: ProviderProfile): { apply(snapshot: RawUsage): Usage | undefined } {
  const accumulator = new ProviderUsageAccumulator(profile);
  // Partial reports must not become zero-filled complete usage.
  let pending: Partial<RawUsage> | undefined = {};
  return {
    apply(snapshot) {
      const buffered = pending;
      for (const key of Object.keys(snapshot) as (keyof RawUsage)[]) {
        const incoming = snapshot[key];
        if (incoming === undefined) continue;
        if (!Number.isInteger(incoming) || incoming < 0) throw new CanonicalValidationError(`$.usage.${key}`, 'must be a finite non-negative integer');
        if (buffered !== undefined) buffered[key] = profile.usage.streaming === 'delta' ? (buffered[key] ?? 0) + incoming : incoming;
      }
      if (buffered === undefined) return accumulator.apply(snapshot);
      if (profile.usage.streaming !== 'delta' && snapshot.totalTokens === undefined
          && (snapshot.inputTokens !== undefined || snapshot.outputTokens !== undefined)) delete buffered.totalTokens;
      if (buffered.inputTokens === undefined || buffered.outputTokens === undefined) return undefined;
      const normalized = accumulator.apply(buffered);
      pending = undefined;
      return normalized;
    },
  };
}

export function rawUsage(value: Record<string, unknown>, conventions: OpenAiChatHostConventions) {
  const inputDetails = typeof value['prompt_tokens_details'] === 'object' && value['prompt_tokens_details'] !== null ? value['prompt_tokens_details'] as Record<string, unknown> : undefined;
  const outputDetails = typeof value['completion_tokens_details'] === 'object' && value['completion_tokens_details'] !== null ? value['completion_tokens_details'] as Record<string, unknown> : undefined;
  return {
    inputTokens: number(value['prompt_tokens']),
    outputTokens: number(value['completion_tokens']),
    totalTokens: number(value['total_tokens']),
    cachedTokens: number(inputDetails?.['cached_tokens']),
    cacheWriteTokens: number(inputDetails?.['cache_write_tokens']),
    reasoningTokens: number(outputDetails?.['reasoning_tokens']),
    ...predictionCounts(outputDetails, conventions),
  };
}

function predictionCounts(outputDetails: Record<string, unknown> | undefined, conventions: OpenAiChatHostConventions) {
  if (conventions.predictionTokensNotPredictedOutputs === true || outputDetails === undefined) return {};
  return {
    acceptedPredictionTokens: number(outputDetails['accepted_prediction_tokens']),
    rejectedPredictionTokens: number(outputDetails['rejected_prediction_tokens']),
  };
}
