import {
  type Termination,
  type JsonObject,
  type ProviderProfile,
  type Usage,
  normalizeProviderUsage,
  type OutputItem,
  createCanonicalIdGenerator,
  canonicalJson,
  type JsonValue,
  type ProviderIngressContext,
  type ModelInvocationResult,
  type OutputContentPart,
} from '@tokedex/core/ir';
import { ANTHROPIC_NATIVE_TERMINATION_REASONS, isUnknownStopReason } from '../terminal-reason.js';
import { fromWire } from './wire-values.js';
import { object, finite } from '../../shared/wire.js';
import type { MessagesThinkingOrigin } from '../thinking-origin.js';
import { AnthropicSearches, citationAnnotation } from '../web-search.js';
import { customToolInput } from './custom-tools.js';
import { hasAnthropicUsage, validateAnthropicMessageResponse } from '../response-validation.js';
import { responseStatus } from '../../shared/termination.js';
import { MESSAGES_PLACES, UnknownMembers } from '../../shared/unknown-members.js';
import { type AnthropicStreamHost, streamReasoningCount } from '../stream-validation.js';

export function termination(stopReason: unknown, hasCalls: boolean, stopDetails?: unknown): Termination {
  const nativeReason = typeof stopReason === 'string' ? stopReason : null;
  // Anthropic's explicit terminal reason is authoritative. A message can
  // legitimately contain client-visible tool calls while ending for another
  // native reason (for example a server-tool loop); do not rewrite that
  // reason merely because output contains calls. The call-shape fallback is
  // only for an absent native reason.
  const reason = nativeReason === null ? (hasCalls ? 'tool_calls' : 'stop') : ANTHROPIC_NATIVE_TERMINATION_REASONS.get(nativeReason) ?? 'unknown';
  return { reason, ...(nativeReason !== null ? { nativeReason } : {}), ...(typeof stopDetails === 'object' && stopDetails !== null ? { details: (isUnknownStopReason(stopReason) ? canonicalJson(stopDetails) : fromWire(stopDetails)) as JsonObject } : {}) };
}

export function usage(raw: unknown, profile: ProviderProfile): Usage {
  const value = object(raw, '$.usage');
  const outputDetails = value['output_tokens_details'];
  const reasoningTokens = typeof outputDetails === 'object' && outputDetails !== null && !Array.isArray(outputDetails)
    ? finite((outputDetails as Record<string, unknown>)['thinking_tokens'])
    : undefined;
  return normalizeProviderUsage({
    inputTokens: finite(value['input_tokens']),
    outputTokens: finite(value['output_tokens']),
    cachedTokens: finite(value['cache_read_input_tokens']),
    cacheWriteTokens: finite(value['cache_creation_input_tokens']),
    reasoningTokens,
  }, profile);
}

export function block(raw: unknown, index: number, assistantMessageId: string, customToolNames: ReadonlySet<string> = new Set(), origin: MessagesThinkingOrigin = 'anthropic', searches?: AnthropicSearches): OutputItem {
  const value = object(raw, `$.content[${index}]`);
  const type = value['type'];
  const ids = createCanonicalIdGenerator();
  if (searches && type === 'web_search_tool_result') return searches.result(value, assistantMessageId);
  if (type === 'text') {
    const text = typeof value['text'] === 'string' ? value['text'] : '';
    const annotations = Array.isArray(value['citations']) ? value['citations'].map((citation) => citationAnnotation(citation, text, searches !== undefined)) : [];
    return { type: 'message', id: ids.next('message'), idSource: 'router', assistantMessageId, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations }] };
  }
  if (type === 'thinking') {
    const thinking = typeof value['thinking'] === 'string' ? value['thinking'] : '';
    return { type: 'reasoning', id: ids.next('reasoning'), idSource: 'router', assistantMessageId, status: 'completed', content: [{ type: 'reasoning_text', text: thinking }], summary: [], ...(typeof value['signature'] === 'string' && value['signature'] !== '' ? { providerState: [{ type: origin === 'minimax' ? 'minimax.thinking' : 'anthropic.thinking', signature: value['signature'] }] } : {}) };
  }
  if (type === 'redacted_thinking' && origin !== 'anthropic') throw new TypeError('MiniMax has no admitted redacted thinking state');
  if (type === 'redacted_thinking') return { type: 'reasoning', id: ids.next('reasoning'), idSource: 'router', assistantMessageId, status: 'completed', content: [], summary: [], providerState: [{ type: 'anthropic.redacted_thinking', data: typeof value['data'] === 'string' ? value['data'] : '' }] };
  if (type === 'tool_use' && typeof value['name'] === 'string' && customToolNames.has(value['name'])) {
    return {
      type: 'custom_tool_call', id: ids.next('call'), idSource: 'router', assistantMessageId, status: 'completed',
      callId: typeof value['id'] === 'string' ? value['id'] : ids.next('call'), callIdSource: typeof value['id'] === 'string' ? 'provider' : 'router',
      name: value['name'], input: customToolInput(value['input'], value['name']),
    };
  }
  if (type === 'tool_use') return { type: 'function_call', id: ids.next('call'), idSource: 'router', assistantMessageId, status: 'completed', callId: typeof value['id'] === 'string' ? value['id'] : ids.next('call'), callIdSource: typeof value['id'] === 'string' ? 'provider' : 'router', name: typeof value['name'] === 'string' ? value['name'] : '', arguments: JSON.stringify(value['input'] ?? {}) };
  const nativeType = typeof type === 'string' ? type : 'unknown';
  return { type: 'opaque', id: typeof value['id'] === 'string' ? value['id'] : ids.next('item'), assistantMessageId, dialect: 'anthropic.messages', nativeType, data: canonicalJson(value) as JsonObject };
}

// Capture only validated provider usage fields. Keep their native key spelling
// and own-field presence; optional undefined is absent from native JSON.
export function selectedNativeUsage(raw: Record<string, unknown>): JsonObject {
  const selected: Record<string, JsonValue> = {};
  for (const key of ['iterations', 'fallback_credit']) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) selected[key] = canonicalJson(raw[key]);
  }
  return selected;
}

export function nativeUsageMetadata(effective: JsonObject, start?: JsonObject, delta?: JsonObject): JsonObject {
  // Publication must not expose the decoder's private snapshots to mutation.
  return canonicalJson({ effective, ...(start === undefined ? {} : { message_start: start }), ...(delta === undefined ? {} : { message_delta: delta }) }) as JsonObject;
}

export function decodeAnthropicResponse(raw: unknown, context: ProviderIngressContext, origin: MessagesThinkingOrigin = 'anthropic', options: AnthropicDecoderOptions = {}): ModelInvocationResult {
  validateAnthropicMessageResponse(raw);
  const value = object(raw, '$');
  const providerResponseId = typeof value['id'] === 'string' ? value['id'] : '';
  const id = context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }, providerResponseId || undefined);
  const assistantMessageId = createCanonicalIdGenerator().next('message');
  const searches = options.translateWebSearch ? new AnthropicSearches('provider', options.retainSearch) : undefined;
  const output: OutputItem[] = [];
  let answer: OutputContentPart[] | undefined;
  if (Array.isArray(value['content'])) value['content'].forEach((entry, index) => {
    const native = object(entry, '$.content[]');
    if (searches && native['type'] === 'server_tool_use' && native['name'] === 'web_search') {
      answer = undefined;
      searches.capture(native);
      return;
    }
    const item = block(entry, index, assistantMessageId, context.customToolNames, origin, searches);
    // Messages splits a single answer at citation boundaries. Keep each
    // part's citation offsets local, but publish one assistant message.
    if (searches?.hasCompletedSearch && item.type === 'message' && typeof item.content !== 'string') {
      if (!answer) {
        answer = [];
        output.push({ ...item, content: answer });
      }
      answer.push(...item.content);
    } else {
      answer = undefined;
      output.push(item);
    }
  });
  searches?.finish();
  const term = termination(value['stop_reason'], output.some((item) => item.type === 'function_call' || item.type === 'custom_tool_call'), value['stop_details']);
  const reported = hasAnthropicUsage(value['usage']);
  const nativeUsage = reported ? selectedNativeUsage(object(value['usage'], '$.usage')) : {};
  const unknown = new UnknownMembers();
  unknown.note(value, MESSAGES_PLACES);
  const response = unknown.on({
    id, ...(providerResponseId !== '' ? { providerResponseId } : {}), object: 'response', provider: context.profile.provider,
    model: typeof value['model'] === 'string' ? value['model'] : '', createdAt: Math.floor(Date.now() / 1000), completedAt: Math.floor(Date.now() / 1000), status: responseStatus(term), output,
    ...(reported ? { usage: usage(value['usage'], context.profile) } : {}), termination: term,
    extensions: { 'anthropic.messages': { ...(typeof value['stop_sequence'] === 'string' ? { stopSequence: value['stop_sequence'] } : {}), ...(Object.keys(nativeUsage).length === 0 ? {} : { usage: nativeUsageMetadata(nativeUsage) }) } },
  });
  return { responses: [response], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
}

export interface AnthropicDecoderOptions {
  /** Convert paired native search blocks only for an admitted translation. */
  readonly translateWebSearch?: boolean;
  /** The compiled host protects the original pair before publishing the action. */
  readonly retainSearch?: boolean;
}

export function outputReasoningTokens(usage: Record<string, unknown>, host?: AnthropicStreamHost): number | undefined {
  const details = usage['output_tokens_details'];
  if (typeof details !== 'object' || details === null || Array.isArray(details)) return undefined;
  return finite(streamReasoningCount(details as Record<string, unknown>, host));
}
