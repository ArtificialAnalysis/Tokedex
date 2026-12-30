import { FidelityError } from '@tokedex/core/ir';
import { REVIEWED_ANTHROPIC_MESSAGES_WIRE, REVIEWED_ANTHROPIC_MODEL_ALIASES } from './reviewed-anthropic-facts.generated.js';

/**
 * What the reviewed Anthropic Messages contract admits for one deployment's
 * model, from the model's catalogue record. The codec encodes from
 * this record and never from the model spelling. See the catalogue README for
 * what each value means and how a new model gets its record.
 */
export interface AnthropicMessagesWire {
  readonly midConversationSystem: 'accepted' | 'absent';
  readonly thinkingBlock: 'accepted' | 'absent';
  readonly adaptiveThinking: 'accepted' | 'absent';
  readonly outputEffort: 'accepted' | 'absent';
  readonly disabledThinking: 'accepted' | 'refused' | 'absent';
  /** Sent when the request names no thinking mode; absent leaves the provider default. */
  readonly omittedReasoning?: 'adaptive' | undefined;
  readonly webSearchClient?: 'cli' | undefined;
  /**
   * Ignored: the model takes a forced choice (`tool` or `any`) but does not
   * honour it. Refused: the upstream refuses a forced choice. Unsupported: the
   * reviewed contract does not admit forced choices. Each refuses a required or
   * named choice before dispatch under either policy, since a text answer
   * cannot stand in for the tool call; auto and none keep their handling.
   */
  readonly toolChoice?: 'ignored' | 'refused' | 'unsupported' | undefined;
  readonly parallelToolUse?: 'ignored' | undefined;
  readonly stopSequences?: 'ignored' | undefined;
  /** Ignored, or no evidence either way (absent): the host takes a manual thinking budget, but only best effort sends it. */
  readonly thinkingBudget?: 'ignored' | 'absent' | undefined;
  /** The model takes a named output effort but does not honour it. */
  readonly reasoningEffort?: 'ignored' | undefined;
  /** The host bounds thinking by this field and ignores `budget_tokens`, so a budget is sent in both. */
  readonly thinkingBudgetField?: 'extra_params.thinking_token_budget' | undefined;
  /** Minimum for enabled thinking without output_config.effort. */
  readonly minimumThinkingBudgetWithoutEffort?: number | undefined;
  /** An effort the host accepts only without a thinking block. */
  readonly refusedEffortWithThinking?: 'medium' | undefined;
  /**
   * Refused: the host refuses a thinking budget beside an output effort, so
   * best effort sends adaptive thinking at that effort and reports the
   * dropped budget. Requires adaptive thinking and an output effort.
   */
  readonly budgetWithEffort?: 'refused' | undefined;
}

/**
 * The record a client encodes from: an explicit record wins, then the reviewed
 * record of the model id or of the dated snapshot its reviewed alias names.
 * An unreviewed id has none.
 */
/** The model id the reviewed catalogue names: a reviewed alias's target, or the id itself. */
export function reviewedAnthropicModel(model: string): string {
  return REVIEWED_ANTHROPIC_MODEL_ALIASES.get(model) ?? model;
}

export function reviewedAnthropicMessagesWire(model: string, explicit?: AnthropicMessagesWire): AnthropicMessagesWire | undefined {
  return explicit ?? REVIEWED_ANTHROPIC_MESSAGES_WIRE.get(REVIEWED_ANTHROPIC_MODEL_ALIASES.get(model) ?? model);
}

/** A body whose thinking budget also reaches the field this host reads; a value the caller set there stands. */
export function withThinkingBudgetField<T extends Readonly<Record<string, unknown>>>(body: T, wire: AnthropicMessagesWire | undefined): T {
  const thinking = body['thinking'] as { readonly type?: unknown; readonly budget_tokens?: unknown } | null | undefined;
  if (wire?.thinkingBudgetField === undefined || thinking?.type !== 'enabled' || typeof thinking.budget_tokens !== 'number') return body;
  return { ...body, extra_params: { thinking_token_budget: thinking.budget_tokens, ...(body['extra_params'] as Record<string, unknown> | undefined) } };
}

// Without a record, a request that needs one of these decisions is refused
// before dispatch; guessing either way could send a body the model rejects or
// hoist an instruction nobody approved.
export function messagesWireSupport<K extends keyof AnthropicMessagesWire>(
  wire: AnthropicMessagesWire | undefined,
  capability: K,
  path: string,
): AnthropicMessagesWire[K] {
  if (wire === undefined) {
    throw new FidelityError([{
      path,
      feature: `${capability} with no reviewed Anthropic wire capability for this deployment`,
      fidelity: 'unsupported',
    }]);
  }
  return wire[capability];
}
