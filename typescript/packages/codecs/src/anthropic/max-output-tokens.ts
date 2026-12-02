import { ConfigurationError } from '@tokedex/core';
import { REVIEWED_ANTHROPIC_MAX_OUTPUT_TOKENS, REVIEWED_ANTHROPIC_MODEL_ALIASES } from './reviewed-anthropic-facts.generated.js';

/**
 * Anthropic counts Extended Thinking tokens against `max_tokens` and requires
 * the maximum to exceed the budget, so a budget at or above the ceiling leaves
 * no room for a reply and is refused here rather than upstream.
 *
 * Its own module so every lane that reaches the Messages wire can land on the
 * same number: the canonical encoder, the legacy `ChatRequest` bridge through
 * `toNative`, and the gateway's native passthrough.
 */
export function resolveAnthropicMaxOutputTokens(options: {
  readonly model: string;
  readonly stated?: number | null | undefined;
  readonly thinkingBudget?: number;
  readonly ceiling?: number;
}): number {
  if (options.stated != null) return options.stated;
  const { model, thinkingBudget: budget } = options;
  const ceiling = options.ceiling
    ?? REVIEWED_ANTHROPIC_MAX_OUTPUT_TOKENS.get(REVIEWED_ANTHROPIC_MODEL_ALIASES.get(model) ?? model);
  if (ceiling === undefined) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'UnsupportedRequest',
      message: `anthropic: the request states no maximum output tokens and "${model}" has no reviewed or configured ceiling; state a maximum on the request or configure maxOutputTokens for this model`,
    });
  }
  if (budget !== undefined && budget >= ceiling) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'UnsupportedRequest',
      message: `anthropic: a thinking budget of ${budget} leaves no room under the ${ceiling}-token output maximum of "${model}"`,
    });
  }
  return ceiling;
}
