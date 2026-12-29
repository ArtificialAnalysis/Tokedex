import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { validateAnthropicStreamEvent } from './stream-validation.js';

describe('Anthropic stream event validation', () => {

  it('reads a message_start without stop fields as null only for a host that streams it so', () => {
    const start = (fields: Record<string, unknown>) => ({
      type: 'message_start',
      message: { id: 'msg-start', type: 'message', role: 'assistant', model: 'fixture-model', content: [], ...fields, usage: { input_tokens: 1, output_tokens: 0 } },
    });
    const host = { streamsMessageStartWithoutStopFields: true } as const;
    // Alibaba's Messages stream, as probed: neither field.
    assert.doesNotThrow(() => validateAnthropicStreamEvent('message_start', start({}), host));
    assert.doesNotThrow(() => validateAnthropicStreamEvent('message_start', start({ stop_reason: null }), host));
    assert.doesNotThrow(() => validateAnthropicStreamEvent('message_start', start({ stop_sequence: null }), host));
    // Anthropic's own stream always sends both as null.
    assert.throws(() => validateAnthropicStreamEvent('message_start', start({})), /stop reason must be null/u);
    assert.throws(() => validateAnthropicStreamEvent('message_start', start({ stop_reason: null })), /stop sequence must be null/u);
    // A present value must still be null.
    assert.throws(() => validateAnthropicStreamEvent('message_start', start({ stop_reason: 'end_turn' }), host), /stop reason must be null/u);
    assert.throws(() => validateAnthropicStreamEvent('message_start', start({ stop_sequence: 'END' }), host), /stop sequence must be null/u);
    assert.throws(() => validateAnthropicStreamEvent('message_start', start({ stop_reason: undefined }), host), /stop reason must be null/u);
  });

  it('accepts the alternate reasoning count only from a reviewed stream host', () => {
    const delta = (details: unknown) => ({
      type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3, output_tokens_details: details },
    });
    const host = { streamReasoningTokenField: 'reasoning_tokens' } as const;
    const event = delta({ reasoning_tokens: 1 });
    assert.doesNotThrow(() => validateAnthropicStreamEvent('message_delta', event, host));
    assert.throws(() => validateAnthropicStreamEvent('message_delta', event));
    assert.doesNotThrow(() => validateAnthropicStreamEvent('message_delta', delta({}), host));
    assert.throws(() => validateAnthropicStreamEvent('message_delta', delta({})));
    assert.throws(() => validateAnthropicStreamEvent('message_delta', delta({ unknown: 0 }), host));
    for (const reasoning_tokens of [-1, 1.5, '2', 4, null]) {
      assert.throws(() => validateAnthropicStreamEvent('message_delta', delta({ reasoning_tokens }), host));
    }
    assert.throws(() => validateAnthropicStreamEvent('message_delta', delta({ reasoning_tokens: 1, thinking_tokens: 2 }), host));
  });

  it('accepts official nullable usage fields and requires terminal output usage', () => {
    assert.doesNotThrow(() => validateAnthropicStreamEvent('message_start', {
      type: 'message_start',
      message: {
        id: 'msg-usage',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 1,
          output_tokens: 0,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
        },
      },
    }));
    assert.doesNotThrow(() => validateAnthropicStreamEvent('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: {
        input_tokens: null,
        output_tokens: 1,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        output_tokens_details: null,
        server_tool_use: null,
      },
    }));
    assert.doesNotThrow(() => validateAnthropicStreamEvent('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: {},
    }));
    assert.throws(() => validateAnthropicStreamEvent('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 0.5 },
    }));
    assert.throws(() => validateAnthropicStreamEvent('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'stop_sequence', stop_sequence: null },
      usage: { output_tokens: 1 },
    }));
    assert.throws(() => validateAnthropicStreamEvent('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: 'unexpected' },
      usage: { output_tokens: 1 },
    }));
  });

  it('accepts nullable refusal details and rejects malformed or non-refusal stream details', () => {
    const event = {
      type: 'message_delta',
      delta: { stop_reason: 'refusal', stop_sequence: null, stop_details: { type: 'refusal', category: null, explanation: null } },
      usage: { output_tokens: 0 },
    };
    assert.doesNotThrow(() => validateAnthropicStreamEvent('message_delta', event));
    for (const delta of [
      { stop_reason: 'refusal', stop_sequence: null, stop_details: { type: 'other' } },
      { stop_reason: 'refusal', stop_sequence: null, stop_details: { type: 'refusal', explanation: 1 } },
      { stop_reason: 'end_turn', stop_sequence: null, stop_details: { type: 'refusal' } },
    ]) {
      assert.throws(() => validateAnthropicStreamEvent('message_delta', { ...event, delta }), TypeError);
    }
  });

  it('rejects initial payload that an incremental decoder would silently drop', () => {
    for (const contentBlock of [
      { type: 'text', text: 'must not be dropped' },
      { type: 'thinking', thinking: 'must not be dropped', signature: '' },
      { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'must not be dropped' } },
    ]) {
      assert.throws(() => validateAnthropicStreamEvent('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: contentBlock,
      }));
    }
    assert.throws(() => validateAnthropicStreamEvent('message_start', {
      type: 'message_start',
      message: {
        id: 'msg-hidden',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5',
        content: [{ type: 'text', text: 'must not be dropped' }],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    }));
    assert.throws(() => validateAnthropicStreamEvent('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'redacted_thinking', data: '' },
    }));
    assert.throws(() => validateAnthropicStreamEvent('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: 7 },
    }));
    // A host that does not sign its thinking sends an empty signature.
    assert.doesNotThrow(() => validateAnthropicStreamEvent('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: '' },
    }));
    assert.throws(() => validateAnthropicStreamEvent('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '', signature: 'must-arrive-as-delta' },
    }));
    assert.throws(() => validateAnthropicStreamEvent('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '', id: 'toolu_unsafe', name: 'lookup', input: {} },
    }));
  });

  it('rejects mismatched event names and malformed sibling fields', () => {
    assert.throws(() => validateAnthropicStreamEvent(undefined, {
      type: 'message_stop',
    }));
    assert.throws(() => validateAnthropicStreamEvent('message_stop', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'hello' },
    }));
    assert.throws(() => validateAnthropicStreamEvent('content_block_delta', {
      type: 'content_block_delta',
      index: 'unsafe',
      delta: { type: 'text_delta', text: 'must not emit' },
    }));
    assert.throws(() => validateAnthropicStreamEvent('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'must not emit', partial_json: { unsafe: true } },
    }));
    assert.throws(() => validateAnthropicStreamEvent('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{}', text: 42 },
    }));
  });
});
