import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import type { ChatDelta, ChatResponse, EncodeMeta, Usage } from '@tokedex/core';
import { encodeResponse, encodeStream } from './encode.js';

const META: EncodeMeta = { created: 1_700_000_000, id: 'resp_usage', model: 'aa/google' };

function response(usage: Usage): ChatResponse {
  return {
    id: 'upstream',
    provider: 'google',
    model: 'gemini',
    text: 'B',
    assistant: null,
    toolCalls: [],
    finishReason: 'stop',
    usage,
  };
}

async function completedUsage(usage: Usage): Promise<unknown> {
  async function* deltas(): AsyncIterable<ChatDelta> {
    yield { text: 'B' };
    yield { finishReason: 'stop', usage };
  }
  let completed: Record<string, unknown> | undefined;
  for await (const frame of encodeStream(deltas(), META)) {
    const data = frame.split('\ndata: ')[1];
    if (data === undefined) continue;
    const event = JSON.parse(data) as Record<string, unknown>;
    if (event['type'] === 'response.completed') completed = event['response'] as Record<string, unknown>;
  }
  assert.ok(completed, 'stream must end with response.completed');
  return completed['usage'];
}

// OpenAI's SDKs type both details objects as required on `ResponseUsage`, so
// clients dereference them unconditionally; an upstream that reports neither
// count (Gemini without thoughts, Anthropic without cache hits) must still get
// both objects on the wire.
const CASES: ReadonlyArray<{ readonly name: string; readonly usage: Usage; readonly wire: unknown }> = [
  {
    name: 'neither count reported',
    usage: { inputTokens: 19, outputTokens: 1, totalTokens: 20 },
    wire: {
      input_tokens: 19,
      output_tokens: 1,
      total_tokens: 20,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  },
  {
    name: 'only the cached count reported',
    usage: { inputTokens: 19, outputTokens: 1, totalTokens: 20, cachedInputTokens: 7 },
    wire: {
      input_tokens: 19,
      output_tokens: 1,
      total_tokens: 20,
      input_tokens_details: { cached_tokens: 7 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  },
  {
    name: 'only the reasoning count reported',
    usage: { inputTokens: 19, outputTokens: 40, totalTokens: 59, reasoningOutputTokens: 39 },
    wire: {
      input_tokens: 19,
      output_tokens: 40,
      total_tokens: 59,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 39 },
    },
  },
];

describe('Responses usage details', () => {
  for (const { name, usage, wire } of CASES) {
    it(`emits both details objects on a non-streamed response: ${name}`, () => {
      assert.deepEqual(encodeResponse(response(usage), META).usage, wire);
    });

    it(`emits both details objects on response.completed: ${name}`, async () => {
      assert.deepEqual(await completedUsage(usage), wire);
    });
  }
});
