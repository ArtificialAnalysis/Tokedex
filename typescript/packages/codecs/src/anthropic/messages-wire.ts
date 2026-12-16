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
   * Ignored: taken but not honoured, sent unchanged and the loss reported.
   * Refused: the upstream refuses a forced choice (`tool` or `any`), so a
   * required or named choice is refused before dispatch; auto and none are sent.
   * Unsupported: the reviewed contract does not admit forced choices, which
   * are refused before dispatch. Auto and none keep their existing handling.
   */
  readonly toolChoice?: 'ignored' | 'refused' | 'unsupported' | undefined;
  readonly parallelToolUse?: 'ignored' | undefined;
  readonly stopSequences?: 'ignored' | undefined;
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
