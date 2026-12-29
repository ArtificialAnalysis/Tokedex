import { WireParseError } from '../../shared/errors.js';
import { isRouterReasoningId, type ProviderReplayState } from '@tokedex/core/ir';
import { base64FromUtf8, utf8FromBase64 } from '../../shared/wire.js';
import { object } from './wire-values.js';

/**
 * Versioned router metadata extension for public Responses egress. This is
 * deliberately outside the native OpenAI response/event fields: provider
 * codecs never receive it, and callers that do not opt into best-effort see
 * no additional wire member.
 */
export const FIDELITY_METADATA_FIELD = 'x-tokedex-fidelity-v1';

// Responses defines encrypted_content as an opaque string. Replay state from
// any provider other than OpenAI rides that lane in a named envelope, so a
// Responses client round-trips it without learning provider-specific fields
// and the router can tell whose state comes back.
const ANTHROPIC_THINKING_ENVELOPE = 'tokedex.anthropic-thinking.v1:';

const MINIMAX_THINKING_ENVELOPE = 'tokedex.minimax-thinking.v1:';

const ANTHROPIC_REDACTED_THINKING_ENVELOPE = 'tokedex.anthropic-redacted-thinking.v1:';

const XAI_REASONING_ENVELOPE = 'tokedex.xai-reasoning.v1:';

const BEDROCK_REASONING_ENVELOPE = 'tokedex.bedrock-reasoning.v1:';

const BEDROCK_REDACTED_REASONING_ENVELOPE = 'tokedex.bedrock-redacted-reasoning.v1:';

// A router-issued reasoning item with no replay state at all (a Gemini thought,
// a Chat-lane reasoning_content) has nothing to pass back. A stateless client
// that asked for encrypted reasoning still needs an encrypted_content to carry
// the item into its next turn, so it gets this exact marker, which carries
// nothing and is dropped when it comes back.
export const NO_REPLAY_STATE_MARKER = 'tokedex.no-replay-state.v1:';

// Some Messages hosts return visible thinking without a signature. Responses
// clients can echo only encrypted_content, losing both the text and the id.
// Carry exactly that public history. It confers no provider state or trust.
const UNSIGNED_THINKING = 'tokedex.unsigned-thinking.v1:';

// Opaque encrypted content (OpenAI's, or any not in a router envelope) that
// looks like a router envelope, or like this escape, rides in this escape and
// is decoded one layer, so no provider's bytes are read as another's state.
const OPAQUE_ENCRYPTED_CONTENT_ENVELOPE = 'tokedex.opaque-encrypted-content.v1:';

const RESERVED_ENCRYPTED_CONTENT_NAMESPACES = [
  ANTHROPIC_THINKING_ENVELOPE, MINIMAX_THINKING_ENVELOPE, ANTHROPIC_REDACTED_THINKING_ENVELOPE, XAI_REASONING_ENVELOPE,
  BEDROCK_REASONING_ENVELOPE, BEDROCK_REDACTED_REASONING_ENVELOPE, OPAQUE_ENCRYPTED_CONTENT_ENVELOPE, NO_REPLAY_STATE_MARKER, UNSIGNED_THINKING,
].map((envelope) => envelope.slice(0, -'v1:'.length));

export function publicOpaqueEncryptedContent(value: string): string {
  return RESERVED_ENCRYPTED_CONTENT_NAMESPACES.some((namespace) => value.startsWith(namespace))
    ? `${OPAQUE_ENCRYPTED_CONTENT_ENVELOPE}${JSON.stringify(value)}`
    : value;
}

export function opaqueEncryptedContent(encryptedContent: string | null | undefined): string | null | undefined {
  if (typeof encryptedContent !== 'string' || !encryptedContent.startsWith(OPAQUE_ENCRYPTED_CONTENT_ENVELOPE)) return encryptedContent;
  let raw: unknown;
  try { raw = JSON.parse(encryptedContent.slice(OPAQUE_ENCRYPTED_CONTENT_ENVELOPE.length)); } catch { raw = undefined; }
  if (typeof raw !== 'string' || raw === '') throw new WireParseError('$.encrypted_content: invalid opaque encrypted content envelope');
  return raw;
}

// The marker is dropped on the way in; it is never forwarded upstream. Anything
// else in its namespace, or the marker on an item the router did not issue, is
// refused rather than read as some provider's encrypted state.
export function withoutNoReplayStateMarker(encryptedContent: string | null | undefined, id: string | undefined, path: string): string | null | undefined {
  if (typeof encryptedContent !== 'string' || !encryptedContent.startsWith(NO_REPLAY_STATE_MARKER.slice(0, -'v1:'.length))) return encryptedContent;
  if (encryptedContent !== NO_REPLAY_STATE_MARKER) throw new WireParseError(`${path}.encrypted_content: malformed no-replay-state marker`);
  if (id === undefined || !isRouterReasoningId(id)) throw new WireParseError(`${path}.encrypted_content: no-replay-state marker on a reasoning item the router did not issue`);
  return undefined;
}

export function unsignedThinkingEnvelope(id: string, text: string): string {
  return UNSIGNED_THINKING + base64FromUtf8(JSON.stringify([id, text]));
}

export function restoreUnsignedThinking(value: Record<string, unknown>, path: string): Record<string, unknown> {
  const carrier = value['encrypted_content'];
  if (value['type'] !== 'reasoning' || typeof carrier !== 'string' || !carrier.startsWith(UNSIGNED_THINKING.slice(0, -'v1:'.length))) return value;
  const invalid = () => new WireParseError(`${path}.encrypted_content: invalid unsigned thinking echo`);
  if (!carrier.startsWith(UNSIGNED_THINKING)) throw invalid();
  let pair: unknown;
  try { pair = JSON.parse(utf8FromBase64(carrier.slice(UNSIGNED_THINKING.length))); } catch { throw invalid(); }
  if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !isRouterReasoningId(pair[0])
    || typeof pair[1] !== 'string' || pair[1] === '' || (value['id'] !== undefined && value['id'] !== pair[0])) throw invalid();
  const [id, text] = pair;
  if (unsignedThinkingEnvelope(id, text) !== carrier) throw invalid();
  for (const [key, type] of [['content', 'reasoning_text'], ['summary', 'summary_text']] as const) {
    const parts = value[key];
    if (parts === undefined) continue;
    if (!Array.isArray(parts)) throw invalid();
    const echo = parts.map((part) => {
      const item = object(part, `${path}.${key}`);
      if (item['type'] !== type || typeof item['text'] !== 'string' || Object.keys(item).length !== 2) throw invalid();
      return item['text'];
    }).join('');
    if (echo !== '' && echo !== text) throw invalid();
  }
  return { ...value, id, content: [{ type: 'reasoning_text', text }], summary: [], encrypted_content: undefined };
}

export function envelopedReplayState(encryptedContent: string | null | undefined) {
  if (typeof encryptedContent !== 'string') return undefined;
  if (encryptedContent.startsWith(OPAQUE_ENCRYPTED_CONTENT_ENVELOPE)) return undefined;
  if (encryptedContent.startsWith(MINIMAX_THINKING_ENVELOPE)) {
    const signature = encryptedContent.slice(MINIMAX_THINKING_ENVELOPE.length);
    if (signature === '') throw new WireParseError('$.encrypted_content: empty MiniMax thinking envelope');
    return { type: 'minimax.thinking' as const, signature };
  }
  if (encryptedContent.startsWith(ANTHROPIC_THINKING_ENVELOPE)) {
    return { type: 'anthropic.thinking' as const, signature: encryptedContent.slice(ANTHROPIC_THINKING_ENVELOPE.length) };
  }
  if (encryptedContent.startsWith(ANTHROPIC_REDACTED_THINKING_ENVELOPE)) {
    return { type: 'anthropic.redacted_thinking' as const, data: encryptedContent.slice(ANTHROPIC_REDACTED_THINKING_ENVELOPE.length) };
  }
  if (encryptedContent.startsWith(BEDROCK_REASONING_ENVELOPE)) {
    const signature = encryptedContent.slice(BEDROCK_REASONING_ENVELOPE.length);
    if (signature === '') throw new WireParseError('$.encrypted_content: empty Bedrock reasoning envelope');
    return { type: 'bedrock.reasoning' as const, signature };
  }
  if (encryptedContent.startsWith(BEDROCK_REDACTED_REASONING_ENVELOPE)) {
    const data = encryptedContent.slice(BEDROCK_REDACTED_REASONING_ENVELOPE.length);
    if (data === '') throw new WireParseError('$.encrypted_content: empty Bedrock redacted reasoning envelope');
    return { type: 'bedrock.redacted_reasoning' as const, data };
  }
  if (encryptedContent.startsWith(XAI_REASONING_ENVELOPE)) {
    const blob = encryptedContent.slice(XAI_REASONING_ENVELOPE.length);
    if (blob.length === 0) throw new WireParseError('$.encrypted_content: empty xAI reasoning envelope');
    return { type: 'xai.reasoning' as const, encryptedContent: blob };
  }
  return undefined;
}

export function envelopedEncryptedContent(state: ProviderReplayState): string | undefined {
  if (state.type === 'anthropic.thinking') return `${ANTHROPIC_THINKING_ENVELOPE}${state.signature}`;
  if (state.type === 'minimax.thinking') return `${MINIMAX_THINKING_ENVELOPE}${state.signature}`;
  if (state.type === 'anthropic.redacted_thinking') return `${ANTHROPIC_REDACTED_THINKING_ENVELOPE}${state.data}`;
  if (state.type === 'xai.reasoning') return `${XAI_REASONING_ENVELOPE}${state.encryptedContent}`;
  if (state.type === 'bedrock.reasoning') return `${BEDROCK_REASONING_ENVELOPE}${state.signature}`;
  if (state.type === 'bedrock.redacted_reasoning') return `${BEDROCK_REDACTED_REASONING_ENVELOPE}${state.data}`;
  return undefined;
}
