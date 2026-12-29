import { ProviderReplayStateSchema } from '@tokedex/core/ir';
import type { AnthropicRedactedThinkingReplayState, AnthropicThinkingReplayState, BedrockReasoningReplayState, BedrockRedactedReasoningReplayState, MiniMaxThinkingReplayState } from '@tokedex/core/ir';
import { WireParseError } from '../shared/errors.js';
import { parseReasoningOrigin, type ReasoningOrigin } from '../shared/reasoning-origin.js';

export type MessagesThinkingOrigin = 'anthropic' | 'minimax';
type ThinkingState = AnthropicThinkingReplayState | MiniMaxThinkingReplayState | BedrockReasoningReplayState;
const MESSAGES_RESERVED = 'tokedex.messages-thinking.';
const MESSAGES_PREFIX = 'tokedex.messages-thinking.v1:';

// The inner value is opaque provider data, never a second router envelope.
export function messagesThinkingCarrier(value: string, field: 'signature' | 'data') {
  if (!value.startsWith(MESSAGES_RESERVED)) return undefined;
  if (value.startsWith(MESSAGES_PREFIX)) {
    try {
      const { provider, continuationDomain, model, kind, bytes, ...rest } = JSON.parse(value.slice(MESSAGES_PREFIX.length));
      const origin = parseReasoningOrigin({ provider, continuationDomain, model });
      if (origin && Object.keys(rest).length === 0 && typeof bytes === 'string' && bytes !== ''
        && (field === 'data' ? kind === 'anthropic.redacted_thinking' : kind === 'anthropic.thinking' || kind === 'minimax.thinking')) {
        return { origin, kind: kind as 'anthropic.thinking' | 'minimax.thinking' | 'anthropic.redacted_thinking', bytes };
      }
    } catch { /* Reject an incomplete router envelope. */ }
  }
  throw new WireParseError('invalid Messages thinking origin envelope');
}

function label({ provider, continuationDomain, model }: ReasoningOrigin, kind: string, bytes: string): string {
  return MESSAGES_PREFIX + JSON.stringify({ provider, continuationDomain, model, kind, bytes });
}

const PREFIX = 'tokedex.minimax-thinking.v1:';
const RESERVED = 'tokedex.minimax-thinking.';
const ANTHROPIC_PREFIX = 'tokedex.anthropic-thinking.v1:';
const ANTHROPIC_RESERVED = 'tokedex.anthropic-thinking.';
const OPENAI_PREFIX = 'tokedex.openai-reasoning.v1:';
const OPENAI_RESERVED = 'tokedex.openai-reasoning.';
// Bedrock Converse reasoning rides a Messages thinking signature, and its
// redacted reasoning a redacted_thinking block's data, each in its own envelope.
const BEDROCK_PREFIX = 'tokedex.bedrock-reasoning.v1:';
const BEDROCK_RESERVED = 'tokedex.bedrock-reasoning.';
const BEDROCK_REDACTED_PREFIX = 'tokedex.bedrock-redacted-reasoning.v1:';
const BEDROCK_REDACTED_RESERVED = 'tokedex.bedrock-redacted-reasoning.';
// Anthropic's own redacted bytes are opaque: bytes that look like a router
// carrier (or like this escape) ride in this envelope, decoded one layer.
const ANTHROPIC_REDACTED_PREFIX = 'tokedex.anthropic-redacted-thinking.v1:';
const ANTHROPIC_REDACTED_RESERVED = 'tokedex.anthropic-redacted-thinking.';
const REDACTED_NAMESPACES = [MESSAGES_RESERVED, BEDROCK_REDACTED_RESERVED, ANTHROPIC_REDACTED_RESERVED];
const RESERVED_NAMESPACES = [MESSAGES_RESERVED, RESERVED, ANTHROPIC_RESERVED, OPENAI_RESERVED, BEDROCK_RESERVED];

/** Encrypted Responses reasoning a Messages client holds in a thinking block's signature. */
export interface OpenAiReasoningCarrier {
  readonly origin: ReasoningOrigin;
  readonly itemId: string;
  readonly encryptedContent: string;
}

const reserved = (signature: string): boolean => RESERVED_NAMESPACES.some((namespace) => signature.startsWith(namespace));

/** Public Messages has no reasoning IDs; the opaque signature carries origin. */
export function publicThinkingSignature(state: ThinkingState, origin?: ReasoningOrigin): string {
  if (origin && state.type !== 'bedrock.reasoning' && state.signature) return label(origin, state.type, state.signature);
  if (state.type === 'minimax.thinking') return `${PREFIX}${JSON.stringify(state.signature)}`;
  if (state.type === 'bedrock.reasoning') return `${BEDROCK_PREFIX}${JSON.stringify(state.signature)}`;
  // Native signatures are opaque: even bytes resembling a router carrier
  // must survive, so escape every reserved namespace for Anthropic as well.
  return reserved(state.signature) ? `${ANTHROPIC_PREFIX}${JSON.stringify(state.signature)}` : state.signature;
}

export function openAiReasoningSignature(carrier: OpenAiReasoningCarrier): string {
  const { provider, continuationDomain, model } = carrier.origin;
  return `${OPENAI_PREFIX}${JSON.stringify({ provider, continuationDomain, model, itemId: carrier.itemId, encryptedContent: carrier.encryptedContent })}`;
}

const INVALID = 'thinking.signature: invalid Messages thinking origin envelope';

/**
 * The encrypted reasoning a signature in the router's OpenAI namespace
 * carries, or why it is no such carrier. Outside that namespace: undefined.
 * Decoding never throws, because only a Group whose bindings admit the
 * replay may read the carrier; any other reads the signature as before.
 */
export function publicOpenAiReasoningCarrier(signature: string): { readonly carrier: OpenAiReasoningCarrier } | { readonly invalid: string } | undefined {
  if (!signature.startsWith(OPENAI_RESERVED)) return undefined;
  if (!signature.startsWith(OPENAI_PREFIX)) return { invalid: INVALID };
  let raw: unknown;
  try { raw = JSON.parse(signature.slice(OPENAI_PREFIX.length)); } catch { return { invalid: INVALID }; }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { invalid: INVALID };
  const { itemId, encryptedContent, ...rest } = raw as Record<string, unknown>;
  const origin = parseReasoningOrigin(rest);
  if (origin === undefined || typeof itemId !== 'string' || itemId === '' || typeof encryptedContent !== 'string' || encryptedContent === '') return { invalid: INVALID };
  return { carrier: { origin, itemId, encryptedContent } };
}

export function publicThinkingState(signature: string): ThinkingState | undefined {
  if (signature === '') return undefined;
  const carried = messagesThinkingCarrier(signature, 'signature');
  if (carried && carried.kind !== 'anthropic.redacted_thinking') return { type: carried.kind, signature: carried.bytes };
  if (!signature.startsWith(RESERVED) && !signature.startsWith(ANTHROPIC_RESERVED) && !signature.startsWith(BEDROCK_RESERVED)) return { type: 'anthropic.thinking', signature };
  const type = signature.startsWith(PREFIX) ? 'minimax.thinking'
    : signature.startsWith(ANTHROPIC_PREFIX) ? 'anthropic.thinking'
      : signature.startsWith(BEDROCK_PREFIX) ? 'bedrock.reasoning' : undefined;
  if (type !== undefined) {
    const prefix = type === 'minimax.thinking' ? PREFIX : type === 'bedrock.reasoning' ? BEDROCK_PREFIX : ANTHROPIC_PREFIX;
    try {
      const raw: unknown = JSON.parse(signature.slice(prefix.length));
      // Interpret only the outer carrier; the inner bytes remain opaque.
      if (typeof raw === 'string' && raw !== '') return { type, signature: raw };
    } catch { /* A claimed router carrier must be complete, not native bytes. */ }
  }
  throw new WireParseError(INVALID);
}

/** Public Messages redacted_thinking data: Anthropic's bytes as they are, Bedrock's in their envelope. */
export function publicRedactedThinkingData(state: AnthropicRedactedThinkingReplayState | BedrockRedactedReasoningReplayState, origin?: ReasoningOrigin): string {
  if (origin && state.type === 'anthropic.redacted_thinking') return label(origin, state.type, state.data);
  if (state.type === 'bedrock.redacted_reasoning') return `${BEDROCK_REDACTED_PREFIX}${state.data}`;
  return REDACTED_NAMESPACES.some((namespace) => state.data.startsWith(namespace)) ? `${ANTHROPIC_REDACTED_PREFIX}${JSON.stringify(state.data)}` : state.data;
}

const INVALID_REDACTED = 'redacted_thinking.data: invalid Messages redacted thinking envelope';


/** The replay state a public redacted_thinking block's data carries. */
export function publicRedactedThinkingState(data: string): AnthropicRedactedThinkingReplayState | BedrockRedactedReasoningReplayState {
  const carried = messagesThinkingCarrier(data, 'data');
  if (carried) return { type: 'anthropic.redacted_thinking', data: carried.bytes };
  if (!REDACTED_NAMESPACES.some((namespace) => data.startsWith(namespace))) return { type: 'anthropic.redacted_thinking', data };
  if (data.startsWith(BEDROCK_REDACTED_PREFIX)) {
    const inner = data.slice(BEDROCK_REDACTED_PREFIX.length);
    const state = { type: 'bedrock.redacted_reasoning' as const, data: inner };
    // The shared schema decides what Bedrock redacted data is (non-empty base64).
    if (!ProviderReplayStateSchema.safeParse(state).success) throw new WireParseError('redacted_thinking.data: invalid Bedrock redacted reasoning envelope');
    return state;
  }
  if (data.startsWith(ANTHROPIC_REDACTED_PREFIX)) {
    try {
      const raw: unknown = JSON.parse(data.slice(ANTHROPIC_REDACTED_PREFIX.length));
      // One layer only: the inner bytes stay opaque, whatever they resemble.
      if (typeof raw === 'string' && raw !== '') return { type: 'anthropic.redacted_thinking', data: raw };
    } catch { /* A claimed carrier must be complete. */ }
  }
  throw new WireParseError(INVALID_REDACTED);
}
