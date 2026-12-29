import type { InputItem, CanonicalResponseRequest } from '@tokedex/core/ir';
import { base64FromUtf8, utf8FromBase64 } from '../../shared/wire.js';

/** Marks a reasoning item decoded from a public Chat client's echoed reasoning_content. */
export const CHAT_REASONING_ECHO_EXTENSION = 'tokedex.chat-public';

export function isChatReasoningEcho(item: InputItem): boolean {
  return item.type === 'reasoning' && item.extensions?.[CHAT_REASONING_ECHO_EXTENSION]?.['reasoningContentEcho'] === true;
}

/**
 * The router's own reasoning replay state on a Chat host: the reasoning text,
 * base64-encoded. It is not encrypted or signed, and needs neither: the caller
 * controls its Chat history anyway, and the envelope carries only text the
 * caller was already shown.
 */
export const PLAIN_REASONING_ENVELOPE = 'tokedex.plain-reasoning.v1:';

export function plainReasoningEnvelope(text: string): string {
  return `${PLAIN_REASONING_ENVELOPE}${base64FromUtf8(text)}`;
}

/** The text a well-formed envelope carries; undefined for anything else. */
export function plainReasoningText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith(PLAIN_REASONING_ENVELOPE)) return undefined;
  let text: string;
  try {
    text = utf8FromBase64(value.slice(PLAIN_REASONING_ENVELOPE.length));
  } catch {
    return undefined;
  }
  return plainReasoningEnvelope(text) === value ? text : undefined;
}

/** A request for encrypted reasoning, and nothing else, in `include`. */
export function encryptedReasoningRequested(request: CanonicalResponseRequest): boolean {
  return request.include?.length === 1 && request.include[0] === 'reasoning.encrypted_content';
}

/** Whether a reasoning item's summary says anything: Kimi Code replays an empty one. */
export function hasSummaryText(item: Extract<InputItem, { readonly type: 'reasoning' }>): boolean {
  return item.summary.some((part) => part.text !== '');
}

/**
 * What a Chat target can replay from a Responses reasoning item: the text of
 * the router's envelope, when the caller asked for encrypted reasoning, or
 * the item's own visible text when it carries no encrypted state. A
 * reference-only item, or one carrying anyone else's state, is `undefined`;
 * an echo whose visible text differs from its envelope is a mismatch.
 */
export function chatReasoningReplay(
  item: InputItem,
  includeRequested: boolean,
): { readonly text: string } | 'mismatch' | undefined {
  if (item.type !== 'reasoning' || item.content.some((part) => part.providerState !== undefined)) return undefined;
  const state = item.providerState;
  if (state !== undefined && (
    state.length !== 1
    || state[0].type !== 'openai.reasoning'
    || state[0].itemId !== item.id
    || (state[0].encryptedContent ?? null) !== (item.encryptedContent ?? null)
  )) return undefined;
  const visible = item.content.map((part) => part.text).join('');
  // OpenCode echoes the envelope's text as its summary, Grok Build as summary and content.
  const summary = hasSummaryText(item) ? item.summary.map((part) => part.text).join('') : undefined;
  if (item.encryptedContent == null) return summary === undefined && item.content.length > 0 ? { text: visible } : undefined;
  const text = includeRequested ? plainReasoningText(item.encryptedContent) : undefined;
  if (text === undefined) return undefined;
  if (summary !== undefined && summary !== text) return undefined;
  return item.content.length > 0 && visible !== text ? 'mismatch' : { text };
}
