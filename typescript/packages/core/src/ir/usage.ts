import { CanonicalValidationError } from './errors.js';
import type { InputUsageDetails, OutputUsageDetails, ProviderProfile, Usage, WireExtensions } from './types.js';

/** Token counts as one provider reported them, before normalization into canonical usage. */
export interface RawProviderUsageSnapshot {
  /** Input tokens the provider reported. */
  readonly inputTokens?: number | undefined;
  /** Output tokens the provider reported. */
  readonly outputTokens?: number | undefined;
  /** Total tokens the provider reported. */
  readonly totalTokens?: number | undefined;
  /** Input tokens served from a prompt cache. */
  readonly cachedTokens?: number | undefined;
  /** Input tokens written to a prompt cache. */
  readonly cacheWriteTokens?: number | undefined;
  /** Output tokens spent on reasoning. */
  readonly reasoningTokens?: number | undefined;
  /** Output tokens spent on the visible answer. */
  readonly answerTokens?: number | undefined;
  /** Predicted output tokens that appeared in the final output. */
  readonly acceptedPredictionTokens?: number | undefined;
  /** Predicted output tokens that did not appear in the final output. */
  readonly rejectedPredictionTokens?: number | undefined;
  /** Input tokens spent on tool use. */
  readonly toolUseTokens?: number | undefined;
  /** Provider-specific usage fields that have no canonical counterpart. */
  readonly extensions?: WireExtensions | undefined;
}

const COUNT_KEYS = [
  'inputTokens', 'outputTokens', 'totalTokens', 'cachedTokens', 'cacheWriteTokens',
  'reasoningTokens', 'answerTokens', 'acceptedPredictionTokens',
  'rejectedPredictionTokens', 'toolUseTokens',
] as const satisfies readonly (keyof RawProviderUsageSnapshot)[];

function details(raw: RawProviderUsageSnapshot): {
  readonly input?: InputUsageDetails;
  readonly output?: OutputUsageDetails;
} {
  const input = {
    ...(raw.cachedTokens !== undefined ? { cachedTokens: raw.cachedTokens } : {}),
    ...(raw.cacheWriteTokens !== undefined ? { cacheWriteTokens: raw.cacheWriteTokens } : {}),
    ...(raw.toolUseTokens !== undefined ? { toolUseTokens: raw.toolUseTokens } : {}),
  };
  const output = {
    ...(raw.reasoningTokens !== undefined ? { reasoningTokens: raw.reasoningTokens } : {}),
    ...(raw.answerTokens !== undefined ? { answerTokens: raw.answerTokens } : {}),
    ...(raw.acceptedPredictionTokens !== undefined ? { acceptedPredictionTokens: raw.acceptedPredictionTokens } : {}),
    ...(raw.rejectedPredictionTokens !== undefined ? { rejectedPredictionTokens: raw.rejectedPredictionTokens } : {}),
  };
  return {
    ...(Object.keys(input).length > 0 ? { input } : {}),
    ...(Object.keys(output).length > 0 ? { output } : {}),
  };
}

/** Where usage records a provider count that normalization corrected. */
export const USAGE_DISCLOSURE_EXTENSION = 'tokedex.usage';

/** Normalize one complete provider usage snapshot according to its selected profile. */
export function normalizeProviderUsage(
  raw: RawProviderUsageSnapshot,
  profile: ProviderProfile,
  path = '$.usage',
): Usage {
  for (const key of COUNT_KEYS) {
    const value = raw[key] as number | undefined;
    if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
      throw new CanonicalValidationError(`${path}.${key}`, 'must be a finite non-negative integer');
    }
  }
  const reportedInput = raw.inputTokens ?? 0;
  const reportedOutput = raw.outputTokens ?? 0;
  const cachedTokens = raw.cachedTokens ?? 0;
  const cacheWriteTokens = raw.cacheWriteTokens ?? 0;
  let reasoningTokens = raw.reasoningTokens ?? 0;
  const inputTokens = profile.usage.inputTokens === 'cache_exclusive'
    ? reportedInput + cachedTokens + cacheWriteTokens
    : reportedInput;
  let outputTokens: number;
  switch (profile.usage.outputTokens) {
    case 'reasoning_inclusive':
      outputTokens = reportedOutput;
      break;
    case 'reasoning_exclusive':
      outputTokens = reportedOutput + reasoningTokens;
      break;
    case 'infer_from_total': {
      if (reasoningTokens === 0) {
        if (raw.totalTokens !== undefined && raw.totalTokens !== inputTokens + reportedOutput) {
          throw new CanonicalValidationError(`${path}.totalTokens`, 'is inconsistent with the reported input and output totals');
        }
        outputTokens = reportedOutput;
        break;
      }
      if (raw.totalTokens === undefined) {
        throw new CanonicalValidationError(`${path}.totalTokens`, 'is required to infer whether reasoning tokens are bundled or additive');
      }
      const bundled = inputTokens + reportedOutput;
      const additive = bundled + reasoningTokens;
      if (raw.totalTokens === bundled) outputTokens = reportedOutput;
      else if (raw.totalTokens === additive) outputTokens = reportedOutput + reasoningTokens;
      else throw new CanonicalValidationError(`${path}.totalTokens`, 'is inconsistent with bundled or additive reasoning totals');
      break;
    }
  }
  const totalTokens = inputTokens + outputTokens;
  if (profile.usage.outputTokens !== 'infer_from_total'
      && raw.totalTokens !== undefined
      && raw.totalTokens !== totalTokens) {
    throw new CanonicalValidationError(`${path}.totalTokens`, 'is inconsistent with the provider profile usage semantics');
  }
  if (cachedTokens + cacheWriteTokens > inputTokens) {
    throw new CanonicalValidationError(`${path}.inputTokensDetails`, 'cache token details exceed normalized input tokens');
  }
  if ((raw.toolUseTokens ?? 0) > inputTokens) {
    throw new CanonicalValidationError(`${path}.inputTokensDetails.toolUseTokens`, 'exceeds normalized input tokens');
  }
  // A host that cuts generation off at the cap can count a few more reasoning tokens than it
  // generated. With no answer count to contradict it, reasoning is clamped to the output it is
  // part of, and the provider's figure is kept as a disclosure; every other count stays as sent.
  const overcounted = raw.answerTokens === undefined && raw.reasoningTokens !== undefined && reasoningTokens > outputTokens;
  if (overcounted) reasoningTokens = outputTokens;
  const answerTokens = raw.answerTokens ?? (raw.reasoningTokens !== undefined ? outputTokens - reasoningTokens : undefined);
  if (answerTokens !== undefined && answerTokens < 0) {
    throw new CanonicalValidationError(`${path}.outputTokensDetails.reasoningTokens`, 'exceeds normalized output tokens');
  }
  if (reasoningTokens + (answerTokens ?? 0) > outputTokens) {
    throw new CanonicalValidationError(`${path}.outputTokensDetails`, 'reasoning and answer token details exceed normalized output tokens');
  }
  if ((raw.acceptedPredictionTokens ?? 0) + (raw.rejectedPredictionTokens ?? 0) > outputTokens) {
    throw new CanonicalValidationError(`${path}.outputTokensDetails`, 'accepted and rejected prediction token details exceed normalized output tokens');
  }
  const normalizedDetails = details({ ...raw, ...(overcounted ? { reasoningTokens } : {}), ...(answerTokens !== undefined ? { answerTokens } : {}) });
  const extensions = overcounted
    ? { ...raw.extensions, [USAGE_DISCLOSURE_EXTENSION]: { reportedReasoningTokens: raw.reasoningTokens! } }
    : raw.extensions;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(normalizedDetails.input !== undefined ? { inputTokensDetails: normalizedDetails.input } : {}),
    ...(normalizedDetails.output !== undefined ? { outputTokensDetails: normalizedDetails.output } : {}),
    ...(extensions !== undefined ? { extensions } : {}),
  };
}

function addSnapshots(
  current: RawProviderUsageSnapshot,
  next: RawProviderUsageSnapshot,
): RawProviderUsageSnapshot {
  const result: Record<string, unknown> = {};
  for (const key of COUNT_KEYS) {
    const prior = current[key] as number | undefined;
    const incoming = next[key] as number | undefined;
    if (prior !== undefined || incoming !== undefined) result[key] = (prior ?? 0) + (incoming ?? 0);
  }
  const extensions = next.extensions ?? current.extensions;
  return { ...result, ...(extensions !== undefined ? { extensions } : {}) } as RawProviderUsageSnapshot;
}

/** Per-stream usage state; cumulative profiles replace populated fields, delta profiles add them. */
export class ProviderUsageAccumulator {
  private raw: RawProviderUsageSnapshot = {};

  constructor(private readonly profile: ProviderProfile) {}

  /** Merges a usage snapshot into the stream state and returns the normalized usage so far. */
  apply(snapshot: RawProviderUsageSnapshot): Usage {
    if (this.profile.usage.streaming === 'delta') {
      this.raw = addSnapshots(this.raw, snapshot);
    } else {
      const populated = Object.fromEntries(
        Object.entries(snapshot).filter(([, value]) => value !== undefined),
      ) as RawProviderUsageSnapshot;
      this.raw = { ...this.raw, ...populated };
      if (snapshot.totalTokens === undefined
          && (snapshot.inputTokens !== undefined || snapshot.outputTokens !== undefined)) {
        const { totalTokens: _totalTokens, ...withoutStaleTotal } = this.raw;
        this.raw = withoutStaleTotal;
      }
    }
    return normalizeProviderUsage(this.raw, this.profile);
  }
}
