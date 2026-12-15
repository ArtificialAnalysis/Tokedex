import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import { anthropicChunkExtractor, type AnthropicRawEvent } from './chunk-extractor.js';

function feed(events: ReadonlyArray<AnthropicRawEvent>): ReturnType<typeof collect> {
  return collect(events);
}

function collect(events: ReadonlyArray<AnthropicRawEvent>) {
  const state = anthropicChunkExtractor.newState();
  const deltas = [];
  for (const e of events) {
    try {
      const out = anthropicChunkExtractor.extract(e, state);
      for (const d of out) deltas.push(d);
    } catch (err) {
      return { deltas, error: err instanceof Error ? err.message : String(err) };
    }
  }
  for (const d of anthropicChunkExtractor.finalize(state)) deltas.push(d);
  return { deltas, error: undefined };
}

describe('anthropic chunk extractor', () => {




  test('attests a completed ordered text, thinking, and tool turn', () => {
    const { deltas } = feed([
      { event: 'message_start', data: { type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 1 } } } },
      { event: 'content_block_start', data: { index: 0, content_block: { type: 'text' } } },
      { event: 'content_block_delta', data: { index: 0, delta: { type: 'text_delta', text: 'before' } } },
      { event: 'content_block_stop', data: { index: 0 } },
      { event: 'content_block_start', data: { index: 1, content_block: { type: 'thinking' } } },
      { event: 'content_block_delta', data: { index: 1, delta: { type: 'thinking_delta', thinking: 'think' } } },
      { event: 'content_block_delta', data: { index: 1, delta: { type: 'signature_delta', signature: 'sig' } } },
      { event: 'content_block_stop', data: { index: 1 } },
      { event: 'content_block_start', data: { index: 2, content_block: { type: 'tool_use', id: 'tool_1', name: 'lookup' } } },
      { event: 'content_block_delta', data: { index: 2, delta: { type: 'input_json_delta', partial_json: '{"q":"x"}' } } },
      { event: 'content_block_stop', data: { index: 2 } },
      { event: 'message_delta', data: { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } } },
    ]);
    const assistant = deltas.find((delta) => delta.assistant !== undefined)?.assistant;
    assert.equal(assistant?.replay?.assistantMessageId, 'assistant_msg_1');
    assert.deepEqual(assistant?.replay?.items.map((item) => item.type), ['message', 'reasoning', 'function_call']);
    assert.deepEqual(assistant?.replay?.items.map((item) => [item.id, item.idSource]), [['message_0', 'router'], ['reasoning_1', 'router'], ['call_2', 'router']]);
    assert.deepEqual(assistant?.toolCalls, [{ id: 'tool_1', name: 'lookup', arguments: { q: 'x' } }]);
  });

  test('a server-owned block opens and closes without inventing a legacy delta', () => {
    const { deltas, error } = feed([
      { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 2 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'mcp_tool_use', id: 'mcptoolu_1', name: 'search', input: {} } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
      { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } } },
      { event: 'message_stop', data: { type: 'message_stop' } },
    ]);
    assert.equal(error, undefined);
    assert.equal(deltas.some((d) => d.toolCallDelta !== undefined || d.text !== undefined), false);
  });


  test('event: error throws (so the stream runner can wrap it as ProviderError)', () => {
    const { deltas, error } = feed([
      { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 5 } } } },
      { event: 'error', data: { type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } } },
    ]);
    assert.equal(deltas.length, 0);
    assert.equal(error, 'Anthropic stream: provider emitted an error event');
    assert.equal(error?.includes('overloaded'), false);
  });

  test('cache token fields propagate into final usage', () => {
    const { deltas } = feed([
      {
        event: 'message_start',
        data: {
          type: 'message_start',
          message: {
            usage: {
              input_tokens: 10,
              cache_read_input_tokens: 200,
              cache_creation_input_tokens: 50,
            },
          },
        },
      },
      {
        event: 'message_delta',
        data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      },
    ]);
    const usage = deltas.find((d) => d.usage !== undefined)?.usage;
    assert.ok(usage);
    assert.equal(usage?.cachedInputTokens, 200);
    assert.equal(usage?.cacheCreationInputTokens, 50);
    assert.equal(usage?.inputTokens, 10 + 200 + 50);
    // Totals include all four buckets.
    assert.equal(usage?.totalTokens, 10 + 2 + 200 + 50);
  });

  test('terminal cumulative usage overrides message_start counters and preserves reasoning detail', () => {
    const { deltas, error } = feed([
      {
        event: 'message_start',
        data: { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 2 } } },
      },
      {
        event: 'message_delta',
        data: {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: {
            input_tokens: 3,
            output_tokens: 7,
            cache_read_input_tokens: 5,
            cache_creation_input_tokens: 2,
            output_tokens_details: { thinking_tokens: 4 },
          },
        },
      },
    ]);
    assert.equal(error, undefined);
    const usage = deltas.find((delta) => delta.usage !== undefined)?.usage;
    assert.deepEqual(usage, {
      inputTokens: 10,
      outputTokens: 7,
      totalTokens: 17,
      cachedInputTokens: 5,
      cacheCreationInputTokens: 2,
      reasoningOutputTokens: 4,
    });
  });

  test('rejects impossible lifecycle and content-block ordering', () => {
    const deltaBeforeStart = feed([{
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'unsafe' } },
    }]);
    assert.equal(deltaBeforeStart.deltas.length, 0);
    assert.match(deltaBeforeStart.error ?? '', /before message_start/);

    const stopBeforeStart = feed([
      { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 1 } } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    ]);
    assert.equal(stopBeforeStart.deltas.length, 0);
    assert.match(stopBeforeStart.error ?? '', /not active/);

    const messageStopFirst = feed([{
      event: 'message_stop',
      data: { type: 'message_stop' },
    }]);
    assert.equal(messageStopFirst.deltas.length, 0);
    assert.match(messageStopFirst.error ?? '', /before message_start/);

    const duplicateMessageStop = feed([
      { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 1 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
      { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } } },
      { event: 'message_stop', data: { type: 'message_stop' } },
      { event: 'message_stop', data: { type: 'message_stop' } },
    ]);
    assert.match(duplicateMessageStop.error ?? '', /after message_stop/);

    const blockAfterMessageDelta = feed([
      { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 1 } } } },
      { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 1 } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    ]);
    assert.equal(blockAfterMessageDelta.deltas.some((delta) => delta.text !== undefined), false);
    assert.match(blockAfterMessageDelta.error ?? '', /after message_delta/);

    const stopWithoutReason = feed([
      { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 1 } } } },
      { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 1 } } },
      { event: 'message_stop', data: { type: 'message_stop' } },
    ]);
    assert.match(stopWithoutReason.error ?? '', /terminal message_delta/);

    const sparseIndex = feed([
      { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 1 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } },
    ]);
    assert.match(sparseIndex.error ?? '', /invalid or duplicate/);

    const reusedIndex = feed([
      { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 1 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    ]);
    assert.match(reusedIndex.error ?? '', /invalid or duplicate/);

    const overlappingBlocks = feed([
      { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 1 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } },
    ]);
    assert.match(overlappingBlocks.error ?? '', /invalid or duplicate/);
  });

  test('takes at most one final thinking signature and requires complete object tool input', () => {
    const unsigned = feed([
      { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 1 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'thought' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    ]);
    assert.equal(unsigned.error, undefined, 'a host that does not sign its thinking closes the block without a signature');

    const postSignature = feed([
      { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 1 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'late' } } },
    ]);
    assert.match(postSignature.error ?? '', /after its signature/);

    const truncatedTool = feed([
      { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 1 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    ]);
    assert.match(truncatedTool.error ?? '', /incomplete/);
  });
});
