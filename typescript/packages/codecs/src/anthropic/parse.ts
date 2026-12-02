import type { AnthropicMessagesResponse, AnthropicResponseBlock, AnthropicUsage } from './translator.js';
import { validateAnthropicMessageResponse } from './response-validation.js';

// Hand-narrowing of the Anthropic Messages API response. Same approach
// as the OpenAI provider — no zod dependency at this layer; swap-in is
// localized to this module if we ever want richer validation.

export function narrowAnthropicResponse(raw: unknown): AnthropicMessagesResponse {
  validateAnthropicMessageResponse(raw);
  if (!isObject(raw)) throw err('response was not an object');
  const id = readString(raw, 'id');
  const model = readString(raw, 'model');
  if (raw['role'] !== 'assistant') {
    throw err(`role expected "assistant", got ${String(raw['role'])}`);
  }
  const contentRaw = raw['content'];
  if (!Array.isArray(contentRaw)) throw err('content must be an array');
  const content = contentRaw.map(narrowResponseBlock);

  const stop_reason = readString(raw, 'stop_reason');

  const usage = narrowUsage(raw['usage']);

  return { id, model, role: 'assistant', content, stop_reason, usage };
}

function narrowResponseBlock(raw: unknown): AnthropicResponseBlock {
  if (!isObject(raw)) throw err('content block was not an object');
  const type = raw['type'];
  switch (type) {
    case 'text': {
      const text = readString(raw, 'text');
      return { type: 'text', text };
    }
    case 'tool_use': {
      const id = readString(raw, 'id');
      const name = readString(raw, 'name');
      const input = raw['input'];
      return { type: 'tool_use', id, name, input };
    }
    case 'thinking': {
      const thinking = readString(raw, 'thinking');
      const signature = typeof raw['signature'] === 'string' ? raw['signature'] : undefined;
      return signature === undefined ? { type: 'thinking', thinking } : { type: 'thinking', thinking, signature };
    }
    default:
      throw err(`unknown content block type: ${String(type)}`);
  }
}

function narrowUsage(raw: unknown): AnthropicUsage {
  if (!isObject(raw)) throw err('usage was not an object');
  const input_tokens = readNumber(raw, 'input_tokens');
  const output_tokens = readNumber(raw, 'output_tokens');
  const cache_creation_input_tokens =
    typeof raw['cache_creation_input_tokens'] === 'number' ? raw['cache_creation_input_tokens'] : undefined;
  const cache_read_input_tokens =
    typeof raw['cache_read_input_tokens'] === 'number' ? raw['cache_read_input_tokens'] : undefined;
  const outputTokensDetailsRaw = raw['output_tokens_details'];
  const output_tokens_details = isObject(outputTokensDetailsRaw)
    ? { thinking_tokens: readNumber(outputTokensDetailsRaw, 'thinking_tokens') }
    : outputTokensDetailsRaw === null ? null : undefined;
  return {
    input_tokens,
    output_tokens,
    ...(cache_creation_input_tokens !== undefined ? { cache_creation_input_tokens } : {}),
    ...(cache_read_input_tokens !== undefined ? { cache_read_input_tokens } : {}),
    ...(output_tokens_details !== undefined ? { output_tokens_details } : {}),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== 'string') {
    throw err(`expected string at "${key}", got ${typeof value}`);
  }
  return value;
}

function readNumber(obj: Record<string, unknown>, key: string): number {
  const value = obj[key];
  if (typeof value !== 'number') {
    throw err(`expected number at "${key}", got ${typeof value}`);
  }
  return value;
}

function err(message: string): Error {
  return new Error(`anthropic response parse: ${message}`);
}
