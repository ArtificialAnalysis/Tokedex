import { carriesContent } from '../shared/unknown-event.js';
import {
  hasAnthropicUsage,
  OPAQUE_CONTENT_BLOCK_TYPES,
  validateAnthropicFallbackBlock,
  validateAnthropicFallbackUsage,
  validateRefusalStopDetails,
} from './response-validation.js';

const EVENT_TYPES: ReadonlySet<string> = new Set([
  'message_start',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
  'message_delta',
  'message_stop',
  'ping',
  'error',
]);

/**
 * Whether nobody has named this event yet. Content arrives in the block events,
 * so a new one says something beside the answer and is not refused.
 */
export function isUnknownAnthropicEvent(type: string): boolean {
  return !EVENT_TYPES.has(type);
}

/** Reviewed differences from the standard Messages stream. */
export interface AnthropicStreamHost {
  /** `message_start` may omit `stop_reason` and `stop_sequence`; a missing field reads as null. */
  readonly streamsMessageStartWithoutStopFields?: true;
  readonly streamReasoningTokenField?: 'reasoning_tokens';
}

export function validateAnthropicStreamEvent(eventName: string | undefined, raw: unknown, host: AnthropicStreamHost = {}): void {
  const value = record(raw);
  const payloadType = nonEmptyString(value['type']);
  if (eventName === undefined) throw new TypeError('Anthropic SSE event name is required');
  if (eventName !== payloadType) {
    throw new TypeError('Anthropic SSE event name does not match its payload type');
  }

  switch (payloadType) {
    case 'message_start': {
      const message = record(value['message']);
      nonEmptyString(message['id']);
      if (message['type'] !== 'message' || message['role'] !== 'assistant') {
        throw new TypeError('Anthropic message_start has an invalid message identity');
      }
      nonEmptyString(message['model']);
      if (!Array.isArray(message['content']) || message['content'].length !== 0) {
        throw new TypeError('Anthropic message_start content must be empty');
      }
      const absent = (field: string) => host.streamsMessageStartWithoutStopFields === true && !Object.hasOwn(message, field);
      if (message['stop_reason'] !== null && !absent('stop_reason')) {
        throw new TypeError('Anthropic message_start stop reason must be null');
      }
      if (message['stop_sequence'] !== null && !absent('stop_sequence')) {
        throw new TypeError('Anthropic message_start stop sequence must be null');
      }
      if (hasAnthropicUsage(message['usage'])) validateUsage(record(message['usage']), { requireOutput: false }, host);
      return;
    }
    case 'content_block_start': {
      requiredIndex(value['index']);
      const block = record(value['content_block']);
      const blockType = requiredString(block['type']);
      if (blockType === 'text') {
        validateExclusiveBlockPayload(block, ['text', 'citations']);
        if (requiredString(block['text']) !== '') {
          throw new TypeError('Anthropic text block start must be empty');
        }
        const citations = block['citations'];
        if (citations !== undefined && citations !== null && (!Array.isArray(citations) || citations.length !== 0)) {
          throw new TypeError('Anthropic text block start citations must be empty');
        }
      }
      else if (blockType === 'thinking') {
        validateExclusiveBlockPayload(block, ['thinking', 'signature']);
        if (requiredString(block['thinking']) !== '') {
          throw new TypeError('Anthropic thinking block start must be empty');
        }
        if (block['signature'] !== undefined && block['signature'] !== '') {
          throw new TypeError('Anthropic thinking block start signature must be empty');
        }
      }
      else if (blockType === 'redacted_thinking') {
        validateExclusiveBlockPayload(block, ['data']);
        nonEmptyString(block['data']);
      }
      else if (blockType === 'tool_use') {
        validateExclusiveBlockPayload(block, ['id', 'name', 'input']);
        nonEmptyString(block['id']);
        nonEmptyString(block['name']);
        const input = record(block['input']);
        if (Object.keys(input).length !== 0) {
          throw new TypeError('Anthropic tool_use block start input must be empty');
        }
      }
      else if (blockType === 'fallback') {
        validateAnthropicFallbackBlock(block);
      }
      // Server-owned block families the router carries as opaque provider state.
      // Their payloads are provider-shaped, so only the discriminator is checked.
      else if (!OPAQUE_CONTENT_BLOCK_TYPES.has(blockType)) {
        throw new TypeError('Anthropic stream content block type is unsupported');
      }
      return;
    }
    case 'content_block_delta': {
      requiredIndex(value['index']);
      const delta = record(value['delta']);
      const deltaType = requiredString(delta['type']);
      if (deltaType === 'text_delta') {
        validateExclusiveDeltaPayload(delta, 'text');
        requiredString(delta['text']);
      } else if (deltaType === 'thinking_delta') {
        validateExclusiveDeltaPayload(delta, 'thinking');
        requiredString(delta['thinking']);
      } else if (deltaType === 'signature_delta') {
        validateExclusiveDeltaPayload(delta, 'signature');
        // Hosts that do not sign thinking send an empty signature: unsigned thinking, with no replay state.
        requiredString(delta['signature']);
      } else if (deltaType === 'input_json_delta') {
        validateExclusiveDeltaPayload(delta, 'partial_json');
        requiredString(delta['partial_json']);
      } else if (deltaType === 'citations_delta') {
        validateExclusiveDeltaPayload(delta, 'citation');
        record(delta['citation']);
      }
      else throw new TypeError('Anthropic stream content delta type is unsupported');
      return;
    }
    case 'content_block_stop':
      requiredIndex(value['index']);
      return;
    case 'message_delta': {
      const delta = record(value['delta']);
      const stopReason = delta['stop_reason'];
      if (stopReason !== null && (typeof stopReason !== 'string' || stopReason === '')) {
        throw new TypeError('Anthropic stream stop reason is malformed');
      }
      const stopSequence = delta['stop_sequence'];
      if (stopReason === 'stop_sequence') {
        if (typeof stopSequence !== 'string' || stopSequence.length === 0) {
          throw new TypeError('Anthropic stream stop sequence is required');
        }
      } else if (stopSequence !== null && stopSequence !== undefined) {
        throw new TypeError('Anthropic stream stop sequence is inconsistent with stop reason');
      }
      validateRefusalStopDetails(delta['stop_details'], stopReason);
      if (hasAnthropicUsage(value['usage'])) validateUsage(record(value['usage']), { requireOutput: true }, host);
      return;
    }
    case 'error': {
      const error = record(value['error']);
      requiredString(error['type']);
      requiredString(error['message']);
      return;
    }
    default:
      // A new kind of block event is content that no reader can place.
      if (isUnknownAnthropicEvent(payloadType) && carriesContent('anthropic.messages', payloadType)) {
        throw new TypeError('Anthropic stream content block event is unsupported');
      }
      return;
  }
}

const DELTA_PAYLOAD_KEYS = ['text', 'thinking', 'signature', 'partial_json', 'citation'] as const;
const BLOCK_PAYLOAD_KEYS = ['text', 'citations', 'thinking', 'signature', 'data', 'id', 'name', 'input'] as const;

function validateExclusiveBlockPayload(
  block: Record<string, unknown>,
  allowed: ReadonlyArray<(typeof BLOCK_PAYLOAD_KEYS)[number]>,
): void {
  for (const key of BLOCK_PAYLOAD_KEYS) {
    if (!allowed.includes(key) && Object.prototype.hasOwnProperty.call(block, key)) {
      throw new TypeError('Anthropic stream content block mixes incompatible payload fields');
    }
  }
}

function validateExclusiveDeltaPayload(
  delta: Record<string, unknown>,
  expected: (typeof DELTA_PAYLOAD_KEYS)[number],
): void {
  for (const key of DELTA_PAYLOAD_KEYS) {
    if (key !== expected && Object.prototype.hasOwnProperty.call(delta, key)) {
      throw new TypeError('Anthropic stream content delta mixes incompatible payload fields');
    }
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Anthropic stream event value must be an object');
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Anthropic stream event field must be a string');
  return value;
}

function nonEmptyString(value: unknown): string {
  const text = requiredString(value);
  if (text.length === 0) throw new TypeError('Anthropic stream event field must be non-empty');
  return text;
}

function requiredIndex(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new TypeError('Anthropic stream content index must be a non-negative integer');
  }
  return value;
}

export function streamReasoningCount(details: Record<string, unknown>, host?: AnthropicStreamHost): unknown {
  const field = host?.streamReasoningTokenField;
  if (field === undefined || !(field in details)) return details['thinking_tokens'];
  if ('thinking_tokens' in details && details['thinking_tokens'] !== details[field]) {
    throw new TypeError('Conflicting Messages reasoning token counts');
  }
  return details[field];
}

/** The output isn't known when a stream starts, and the input can come later. The decoder checks that it came. */
function validateUsage(
  value: Record<string, unknown>,
  { requireOutput }: { readonly requireOutput: boolean },
  host: AnthropicStreamHost,
): void {
  if ('input_tokens' in value) optionalCount(value['input_tokens']);
  if (requireOutput) requiredCount(value['output_tokens']);
  else if ('output_tokens' in value) optionalCount(value['output_tokens']);
  if ('cache_read_input_tokens' in value) optionalCount(value['cache_read_input_tokens']);
  if ('cache_creation_input_tokens' in value) optionalCount(value['cache_creation_input_tokens']);
  const outputTokens = value['output_tokens'];
  const details = value['output_tokens_details'];
  if (details !== undefined && details !== null) {
    const detailValue = record(details);
    const count = streamReasoningCount(detailValue, host);
    // A host using reasoning_tokens can send an empty object with thinking disabled.
    if (!host.streamReasoningTokenField || Object.keys(detailValue).length !== 0) requiredCount(count);
    if (typeof outputTokens === 'number' && (count as number) > outputTokens) {
      throw new TypeError('Anthropic stream reasoning token count exceeds output tokens');
    }
  }
  validateAnthropicFallbackUsage(value);
}

function requiredCount(value: unknown): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new TypeError('Anthropic stream usage count must be a non-negative integer');
  }
}

function optionalCount(value: unknown): void {
  if (value !== null) requiredCount(value);
}
