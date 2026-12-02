import type { AnthropicMessagesWire } from './messages-wire.js';
import { REVIEWED_ANTHROPIC_MESSAGES_WIRE } from './reviewed-anthropic-facts.generated.js';

// The reviewed records every compiled Anthropic deployment carries, plus the
// ones kept for models no production Group serves (Haiku 4.5's manual
// thinking among them), so the codec's approximations keep a subject.

/** The reviewed record of a model. */
export function reviewedMessagesWire(model: string): AnthropicMessagesWire {
  const wire = REVIEWED_ANTHROPIC_MESSAGES_WIRE.get(model);
  if (wire === undefined) throw new Error(`shipped Anthropic wire record ${model} missing: a refresh removed it, or it was never a shipped id; see kind shipped-input in scripts/shipped-reads/allow.json`);
  return wire;
}

/** The reviewed record for a request's model, or none for a spelling with no record. */
export function messagesWireForModel(model: string): AnthropicMessagesWire | undefined {
  return REVIEWED_ANTHROPIC_MESSAGES_WIRE.get(model);
}
