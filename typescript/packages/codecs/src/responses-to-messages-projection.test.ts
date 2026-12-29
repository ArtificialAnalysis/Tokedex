import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import type { ProviderIngressContext } from '@tokedex/core/ir';
import { encodeCompiledAnthropicResponse } from './anthropic/native/encode-response.js';
import { createAnthropicPublicStreamProjector } from './anthropic/public-canonical.js';
import { validateAnthropicStreamEvent } from './anthropic/stream-validation.js';
import { createResponsesStreamDecoder } from './responses/provider/stream-decoder.js';
import { decodeResponsesResponse } from './responses/provider/decode-response.js';
import { OPENAI_RESPONSES_PROFILE } from './responses/provider/profile.js';

const TEXT = 'I will read the file first.';
const ARGUMENTS = '{"path":"a.ts"}';

function ingress(): ProviderIngressContext {
  return { profile: OPENAI_RESPONSES_PROFILE, publicResponseIdFor: () => 'msg_public_1' };
}

const messageItem = {
  type: 'message', id: 'msg_plan', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text: TEXT, annotations: [] }],
};
const functionCallItem = {
  type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'Read', arguments: ARGUMENTS, status: 'completed',
};
const reasoningItem = {
  type: 'reasoning', id: 'rs_plan', summary: [{ type: 'summary_text', text: 'Read before judging.' }], content: [],
};

function buffered(output: readonly unknown[]): Readonly<Record<string, unknown>> {
  return encodeCompiledAnthropicResponse(
    decodeResponsesResponse({
      id: 'resp_native', object: 'response', model: 'provider-private-model', created_at: 1, status: 'completed',
      output, usage: { input_tokens: 4, output_tokens: 9, total_tokens: 13 },
    }, ingress()),
    { id: 'msg_public_1', model: 'gpt-5.6-luna' },
  );
}

function created(status = 'in_progress') {
  return { type: 'response.created', sequence_number: 0, response: { id: 'resp_native', object: 'response', model: 'provider-private-model', created_at: 1, status, output: [] } };
}

function completed(sequenceNumber: number, output: readonly unknown[]) {
  return { type: 'response.completed', sequence_number: sequenceNumber, response: { id: 'resp_native', object: 'response', model: 'provider-private-model', created_at: 1, status: 'completed', output, usage: { input_tokens: 4, output_tokens: 9, total_tokens: 13 } } };
}

function messageEvents(first: number, outputIndex: number): readonly unknown[] {
  const common = { output_index: outputIndex, item_id: 'msg_plan', content_index: 0 };
  return [
    { type: 'response.output_item.added', sequence_number: first, output_index: outputIndex, item: { type: 'message', id: 'msg_plan', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', sequence_number: first + 1, ...common, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', sequence_number: first + 2, ...common, delta: 'I will read ', logprobs: [] },
    { type: 'response.output_text.delta', sequence_number: first + 3, ...common, delta: 'the file first.', logprobs: [] },
    { type: 'response.output_text.done', sequence_number: first + 4, ...common, text: TEXT, logprobs: [] },
    { type: 'response.content_part.done', sequence_number: first + 5, ...common, part: { type: 'output_text', text: TEXT, annotations: [] } },
    { type: 'response.output_item.done', sequence_number: first + 6, output_index: outputIndex, item: messageItem },
  ];
}

function functionCallEvents(first: number, outputIndex: number): readonly unknown[] {
  return [
    { type: 'response.output_item.added', sequence_number: first, output_index: outputIndex, item: { type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'Read', arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', sequence_number: first + 1, output_index: outputIndex, item_id: 'fc_read', delta: ARGUMENTS },
    { type: 'response.function_call_arguments.done', sequence_number: first + 2, output_index: outputIndex, item_id: 'fc_read', name: 'Read', arguments: ARGUMENTS },
    { type: 'response.output_item.done', sequence_number: first + 3, output_index: outputIndex, item: functionCallItem },
  ];
}

function reasoningSummaryEvents(first: number, outputIndex: number): readonly unknown[] {
  const common = { output_index: outputIndex, item_id: 'rs_plan', summary_index: 0 };
  return [
    { type: 'response.output_item.added', sequence_number: first, output_index: outputIndex, item: { type: 'reasoning', id: 'rs_plan', summary: [], content: [] } },
    { type: 'response.reasoning_summary_part.added', sequence_number: first + 1, ...common, part: { type: 'summary_text', text: '' } },
    { type: 'response.reasoning_summary_text.delta', sequence_number: first + 2, ...common, delta: 'Read before judging.' },
    { type: 'response.reasoning_summary_text.done', sequence_number: first + 3, ...common, text: 'Read before judging.' },
    { type: 'response.reasoning_summary_part.done', sequence_number: first + 4, ...common, part: { type: 'summary_text', text: 'Read before judging.' } },
    { type: 'response.output_item.done', sequence_number: first + 5, output_index: outputIndex, item: reasoningItem },
  ];
}

function project(stream: readonly unknown[]): readonly { readonly event: string; readonly data: Record<string, unknown> }[] {
  const decoder = createResponsesStreamDecoder(ingress());
  const projector = createAnthropicPublicStreamProjector({ model: 'gpt-5.6-luna' });
  const frames: string[] = [];
  for (const wire of stream) for (const event of decoder.decode(wire)) frames.push(...projector.project(event));
  decoder.finish();
  return frames.map((frame) => {
    const match = /^event: ([^\n]+)\ndata: (.+)\n\n$/s.exec(frame);
    assert.ok(match, `invalid SSE frame ${frame}`);
    const event = match[1] as string;
    const data = JSON.parse(match[2] as string) as Record<string, unknown>;
    validateAnthropicStreamEvent(event, data);
    return { event, data };
  });
}

function blocks(frames: readonly { readonly event: string; readonly data: Record<string, unknown> }[]): readonly string[] {
  return frames
    .filter((frame) => frame.event === 'content_block_start')
    .map((frame) => String((frame.data['content_block'] as Record<string, unknown>)['type']));
}

function joined(frames: readonly { readonly event: string; readonly data: Record<string, unknown> }[], deltaType: string, field: string): string {
  return frames
    .filter((frame) => frame.event === 'content_block_delta' && (frame.data['delta'] as Record<string, unknown>)['type'] === deltaType)
    .map((frame) => String((frame.data['delta'] as Record<string, unknown>)[field]))
    .join('');
}

describe('OpenAI Responses assistant text projected onto the Anthropic Messages dialect', () => {

  it('keeps streamed text deltas on either side of the function call', () => {
    const cases = [
      { stream: [created(), ...messageEvents(1, 0), ...functionCallEvents(8, 1), completed(12, [messageItem, functionCallItem])], expected: ['text', 'tool_use'] },
      { stream: [created(), ...functionCallEvents(1, 0), ...messageEvents(5, 1), completed(12, [functionCallItem, messageItem])], expected: ['tool_use', 'text'] },
    ];
    for (const { stream, expected } of cases) {
      const frames = project(stream);
      assert.deepEqual(blocks(frames), expected);
      assert.equal(joined(frames, 'text_delta', 'text'), TEXT);
      assert.equal(joined(frames, 'input_json_delta', 'partial_json'), ARGUMENTS);
      const terminal = frames.find((frame) => frame.event === 'message_delta');
      assert.equal((terminal?.data['delta'] as Record<string, unknown>)['stop_reason'], 'tool_use');
    }
  });

  // A provider that always summarizes (xAI) gives Messages clients its
  // summary as unsigned thinking, as Chat clients get reasoning_content. An
  // echo of it carries no signature, so it never binds as provider state.
  it('gives a reasoning summary as unsigned thinking, buffered and streamed alike', () => {
    const wire = buffered([reasoningItem, messageItem, functionCallItem]);
    assert.deepEqual((wire['content'] as Record<string, unknown>[])[0], { type: 'thinking', thinking: 'Read before judging.' });
    const frames = project([created(), ...reasoningSummaryEvents(1, 0), ...messageEvents(7, 1), ...functionCallEvents(14, 2), completed(20, [reasoningItem, messageItem, functionCallItem])]);
    assert.deepEqual(blocks(frames), ['thinking', 'text', 'tool_use']);
    assert.equal(joined(frames, 'thinking_delta', 'thinking'), 'Read before judging.');
    assert.equal(frames.some((frame) => (frame.data['delta'] as Record<string, unknown> | undefined)?.['type'] === 'signature_delta'), false);
  });
});
