import { canonicalJson, type JsonObject } from '@tokedex/core/ir';
import { validateAnthropicMessageResponse } from './response-validation.js';
import { validateAnthropicStreamEvent } from './stream-validation.js';

export type AnthropicFallbackObservation =
  | { readonly kind: 'message'; readonly model: string; readonly usage: JsonObject; readonly boundaries: readonly { readonly index: number; readonly block: JsonObject }[]; readonly stopReason: string; readonly stopSequence?: string | null }
  | { readonly kind: 'start'; readonly model: string; readonly usage: JsonObject }
  | { readonly kind: 'boundary'; readonly index: number; readonly block: JsonObject }
  | { readonly kind: 'usage'; readonly usage: JsonObject; readonly stopReason: string | null; readonly stopSequence?: string | null }
  | { readonly kind: 'stop' };

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('Anthropic selected observation requires an object');
  return value as Record<string, unknown>;
}

/** Only validated native counts and credit accounting, never credit tokens or prompt content. */
function selectedUsage(value: unknown): JsonObject {
  const usage = record(value);
  const selected: Record<string, unknown> = {};
  for (const key of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'iterations', 'fallback_credit']) {
    if (Object.hasOwn(usage, key) && usage[key] !== undefined) selected[key] = usage[key];
  }
  if (Object.hasOwn(usage, 'output_tokens_details') && usage['output_tokens_details'] !== undefined) {
    const details = usage['output_tokens_details'];
    selected['output_tokens_details'] = details === null ? null : { thinking_tokens: record(details)['thinking_tokens'] };
  }
  return canonicalJson(selected) as JsonObject;
}

function selectedStopSequence(value: Record<string, unknown>): { readonly stopSequence?: string | null } {
  return Object.hasOwn(value, 'stop_sequence') && value['stop_sequence'] !== undefined
    ? { stopSequence: value['stop_sequence'] as string | null }
    : {};
}

/** Detached checked evidence; this reader supplies no routing or target authority. */
export function readAnthropicFallbackMessageObservation(raw: unknown): AnthropicFallbackObservation & { readonly kind: 'message' } {
  validateAnthropicMessageResponse(raw);
  const value = record(raw);
  const content = value['content'] as Record<string, unknown>[];
  return {
    kind: 'message', model: value['model'] as string, usage: selectedUsage(value['usage']),
    boundaries: content.flatMap((block, index) => block['type'] === 'fallback' ? [{ index, block: canonicalJson(block) as JsonObject }] : []),
    stopReason: value['stop_reason'] as string, ...selectedStopSequence(value),
  };
}

/** Frames with no selected evidence produce nothing; empty usage frames are still retained. */
export function readAnthropicFallbackStreamObservation(raw: unknown): AnthropicFallbackObservation | undefined {
  const value = record(raw);
  const type = value['type'];
  validateAnthropicStreamEvent(typeof type === 'string' ? type : undefined, raw);
  if (type === 'message_start') {
    const message = record(value['message']);
    return { kind: 'start', model: message['model'] as string, usage: selectedUsage(message['usage']) };
  }
  if (type === 'content_block_start') {
    const block = record(value['content_block']);
    if (block['type'] === 'fallback') return { kind: 'boundary', index: value['index'] as number, block: canonicalJson(block) as JsonObject };
  }
  if (type === 'message_delta') {
    const delta = record(value['delta']);
    return { kind: 'usage', usage: selectedUsage(value['usage']), stopReason: delta['stop_reason'] as string | null, ...selectedStopSequence(delta) };
  }
  if (type === 'message_stop') return { kind: 'stop' };
  return undefined;
}
