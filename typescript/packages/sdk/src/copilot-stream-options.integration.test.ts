import { anthropic } from '@tokedex/anthropic';
import { decodeChatSdkRequest, decodeRequest as decodeOpenAiChatRequest, encodeReplayableChatSdkStream } from '@tokedex/codecs/openai-chat';
import type { ChatDelta, ProviderClient } from '@tokedex/core';
import { createRouter, streamResponse } from '@tokedex/core';
import { openai } from '@tokedex/openai';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

interface CapturedFetch {
  readonly fetch: typeof fetch;
  readonly bodies: Array<Record<string, unknown>>;
}

function captureStream(body: string): CapturedFetch {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  return { fetch: fetchImpl, bodies };
}

function sse(data: unknown, event?: string): string {
  return `${event === undefined ? '' : `event: ${event}\n`}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
}

async function runCopilotStream(provider: ProviderClient): Promise<ChatDelta[]> {
  const decoded = decodeOpenAiChatRequest({
    model: 'aa/managed-model',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
    stream_options: { include_usage: true },
  });
  // The SDK Chat projection over canonical execution, as the compiled Router serves it.
  const router = createRouter({ routes: [{ provider, model: decoded.request.model }] });
  const deltas: ChatDelta[] = [];
  for await (const delta of encodeReplayableChatSdkStream(streamResponse(router, decodeChatSdkRequest({ ...decoded.request, stream: true })))) deltas.push(delta);
  return deltas;
}

function assertStreamedUsage(deltas: readonly ChatDelta[]): void {
  const usage = deltas.findLast((delta) => delta.usage !== undefined)?.usage;
  assert.ok(usage !== undefined, 'terminal Chat delta includes provider-reported usage');
  assert.ok(usage.inputTokens > 0);
  assert.ok(usage.outputTokens > 0);
  assert.equal(usage.totalTokens, usage.inputTokens + usage.outputTokens);
}

describe('GitHub Copilot Chat stream_options cross-provider fidelity', () => {

  it('omits Chat stream_options from OpenAI Responses while retaining terminal usage', async () => {
    const terminalResponse = {
      id: 'resp_usage', model: 'managed-model', created_at: 1, completed_at: 2, status: 'completed', output: [],
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
    };
    const transport = captureStream([
      sse({ type: 'response.completed', sequence_number: 0, response: terminalResponse }),
      sse('[DONE]'),
    ].join(''));

    const deltas = await runCopilotStream(openai({
      apiKey: 'key',
      baseUrl: 'https://responses.test',
      fetch: transport.fetch,
    }));

    assert.equal(transport.bodies[0]?.['stream_options'], undefined);
    assertStreamedUsage(deltas);
  });

  it('omits Chat stream_options from Anthropic Messages while retaining streamed usage', async () => {
    const transport = captureStream([
      sse({ type: 'message_start', message: { id: 'msg_usage', type: 'message', role: 'assistant', model: 'managed-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0 } } }, 'message_start'),
      sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start'),
      sse({ type: 'content_block_stop', index: 0 }, 'content_block_stop'),
      sse({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } }, 'message_delta'),
      sse({ type: 'message_stop' }, 'message_stop'),
    ].join(''));

    const deltas = await runCopilotStream(anthropic({
      apiKey: 'key',
      baseUrl: 'https://anthropic.test',
      fetch: transport.fetch,
      maxOutputTokens: 128_000,
    }));

    assert.equal(transport.bodies[0]?.['stream_options'], undefined);
    assertStreamedUsage(deltas);
  });

});
