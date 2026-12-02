import type { CanonicalResponse } from '@tokedex/core/ir';
import type { Usage } from '@tokedex/core';

import type { BilledAttempt } from '../pricing/types.js';

interface NativeIteration {
  readonly fallback: boolean;
  readonly model: string | undefined;
  readonly usage: Usage;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** Anthropic's per-attempt records; top-level usage covers only the returned attempt. */
function nativeIterations(response: CanonicalResponse, requestedModel: string | undefined): readonly NativeIteration[] | undefined {
  const usage = (response.extensions?.['anthropic.messages'] as { readonly usage?: { readonly effective?: { readonly iterations?: unknown } } } | undefined)?.usage;
  const iterations = usage?.effective?.iterations;
  if (!Array.isArray(iterations) || iterations.length === 0) return undefined;
  return iterations.map((raw: unknown): NativeIteration => {
    const entry = (raw ?? {}) as Record<string, unknown>;
    const cached = count(entry['cache_read_input_tokens']);
    const written = count(entry['cache_creation_input_tokens']);
    const input = count(entry['input_tokens']) + cached + written;
    const output = count(entry['output_tokens']);
    // Anthropic names iteration models only once a fallback ran; an unnamed
    // `message` attempt is the requested model. Compaction records stay unpriced.
    const model = typeof entry['model'] === 'string' && entry['type'] !== 'compaction' ? entry['model']
      : entry['type'] === 'message' ? requestedModel : undefined;
    return { fallback: entry['type'] === 'fallback_message', model, usage: { inputTokens: input, outputTokens: output, totalTokens: input + output, cachedInputTokens: cached, cacheCreationInputTokens: written } };
  });
}

/**
 * Every attempt Anthropic billed for a turn a provider fallback ran in, in
 * the order they ran; undefined when none ran, so the turn's own usage is its
 * one billed attempt. An unnamed `message` attempt is `requestedModel`.
 */
export function providerBilledAttempts(response: CanonicalResponse | undefined, requestedModel: string | undefined): readonly BilledAttempt[] | undefined {
  const iterations = response === undefined ? undefined : nativeIterations(response, requestedModel);
  return iterations?.some((entry) => entry.fallback) === true ? iterations.map(({ model, usage }) => ({ model, usage })) : undefined;
}

/**
 * The model that served a turn a provider fallback handed off, for one of
 * the request's `targets`. A named target: the model the turn's last
 * fallback boundary handed off to, else the one the response names, and only
 * when the request named it, which is how the Engine reads it for the
 * serving receipt. The provider's own choice (a target with no model): the
 * model the last boundary names, whatever it is, and never the one the
 * response names. That is narrower than the Engine's reading: with no
 * boundary the receipt, and so the span cost, follows the model the response
 * names, while the ledger stays at the dispatched model. Undefined when the
 * model is `dispatchedModel` or nothing says another model served, so a
 * response that only names its model otherwise (a dated id, an alias) is
 * never priced by that name. The spend ledger reads it, for a turn whose
 * response bills no attempts: the meter settles before the serving receipt
 * exists. The span cost reads the receipt.
 */
export function providerFallbackServedModel(response: CanonicalResponse | undefined, dispatchedModel: string, targets: readonly { readonly model: string | undefined }[]): string | undefined {
  if (response === undefined || targets.length === 0) return undefined;
  let handedTo: string | undefined;
  for (const item of response.output) {
    if (item.type !== 'opaque' || item.nativeType !== 'fallback') continue;
    const to = (item.data['to'] as { readonly model?: unknown } | null | undefined)?.model;
    if (typeof to === 'string') handedTo = to;
  }
  const providerChooses = targets.some((target) => target.model === undefined);
  const served = providerChooses ? handedTo : handedTo ?? response.model;
  if (served === undefined || served === dispatchedModel) return undefined;
  return providerChooses || targets.some((target) => target.model === served) ? served : undefined;
}
