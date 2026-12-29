import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import type { CanonicalStreamEvent, ProviderIngressContext } from '@tokedex/core/ir';
import { createResponsesStreamDecoder, type ResponsesStreamDecoder } from './provider/stream-decoder.js';
import { decodeResponsesResponseObject } from './provider/decode-response.js';
import { OPENAI_RESPONSES_PROFILE } from './provider/profile.js';

function context(responseId = 'resp_public'): ProviderIngressContext {
  return {
    profile: OPENAI_RESPONSES_PROFILE,
    publicResponseIdFor: () => responseId,
  };
}

function created(sequenceNumber = 0) {
  return {
    type: 'response.created',
    sequence_number: sequenceNumber,
    response: {
      id: 'resp_native',
      model: 'gpt-5-mini-2025-08-07',
      created_at: 1,
      status: 'in_progress',
      output: [],
    },
  };
}

function functionCall(id: string, callId: string, name: string, status = 'in_progress') {
  return {
    type: 'function_call',
    id,
    call_id: callId,
    name,
    arguments: '',
    status,
  };
}

function added(
  sequenceNumber: number,
  outputIndex: number,
  id: string,
  callId: string,
  name: string,
) {
  return {
    type: 'response.output_item.added',
    sequence_number: sequenceNumber,
    output_index: outputIndex,
    item: functionCall(id, callId, name),
  };
}

function argumentsDone(
  sequenceNumber: number,
  outputIndex: number,
  itemId: string,
  extra: Readonly<Record<string, unknown>> = {},
) {
  return {
    type: 'response.function_call_arguments.done',
    sequence_number: sequenceNumber,
    output_index: outputIndex,
    item_id: itemId,
    arguments: '{"route":"ok"}',
    ...extra,
  };
}

function decodeOne(decoder: ResponsesStreamDecoder, wire: unknown): CanonicalStreamEvent {
  const decoded = decoder.decode(wire);
  assert.equal(decoded.length, 1);
  return decoded[0]?.event as CanonicalStreamEvent;
}

describe('OpenAI Responses complete provider usage', () => {
  it('leaves incomplete buffered and streamed terminal usage absent', () => {
    for (const usage of [undefined, null, {}, { input_tokens: 90 }, { output_tokens: 33 }, { total_tokens: 123 }, { input_tokens_details: { cached_tokens: 20 } }]) {
      for (const status of ['completed', 'incomplete', 'failed']) {
        const response = { ...created().response, status, usage };
        assert.equal(decodeResponsesResponseObject(response, context()).usage, undefined);
        const decoder = createResponsesStreamDecoder(context());
        decodeOne(decoder, created());
        const terminal = decodeOne(decoder, { type: `response.${status}`, sequence_number: 1, response });
        assert.ok('response' in terminal);
        assert.equal(terminal.response.usage, undefined);
      }
    }
  });

  it('preserves explicit zero counts and validates complete reports', () => {
    const response = { ...created().response, status: 'completed', usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } };
    const expected = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    assert.deepEqual(decodeResponsesResponseObject(response, context()).usage, expected);
    const decoder = createResponsesStreamDecoder(context());
    decodeOne(decoder, created());
    const terminal = decodeOne(decoder, { type: 'response.completed', sequence_number: 1, response });
    assert.ok('response' in terminal);
    assert.deepEqual(terminal.response.usage, expected);
    for (const usage of [{ input_tokens: -1, output_tokens: 2 }, { input_tokens: 1, output_tokens: 0.5 }, { input_tokens: 1, output_tokens: 2, total_tokens: 4 }]) {
      assert.throws(() => decodeResponsesResponseObject({ ...response, usage }, context()));
    }
  });
});

describe('OpenAI Responses text logprobs on the stream', () => {
  const text = (sequenceNumber: number, type: 'response.output_text.delta' | 'response.output_text.done') => ({
    type, sequence_number: sequenceNumber, item_id: 'msg_1', output_index: 0, content_index: 0,
    ...(type === 'response.output_text.delta' ? { delta: 'hi' } : { text: 'hi' }),
  });
  const opened = (decoder: ResponsesStreamDecoder) => {
    decodeOne(decoder, created());
    decodeOne(decoder, { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } });
    decodeOne(decoder, { type: 'response.content_part.added', sequence_number: 2, output_index: 0, item_id: 'msg_1', content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
    return decoder;
  };

  it('refuses text events without logprobs from OpenAI, and reads them as none from a host that streams text without them', () => {
    for (const [index, type] of (['response.output_text.delta', 'response.output_text.done'] as const).entries()) {
      assert.throws(() => opened(createResponsesStreamDecoder(context())).decode(text(3, type)), /\$\.logprobs: expected array/);
      const host = opened(createResponsesStreamDecoder(context(), { streamsTextWithoutLogprobs: true }));
      if (index === 1) decodeOne(host, text(3, 'response.output_text.delta'));
      const event = decodeOne(host, text(4, type));
      assert.equal(event.type, type);
      assert.deepEqual('logprobs' in event ? event.logprobs : undefined, []);
    }
  });
});

describe('OpenAI Responses function-call stream assembly', () => {

  it('accepts a matching native name and rejects name or call-id conflicts', () => {
    const matching = createResponsesStreamDecoder(context());
    decodeOne(matching, created());
    decodeOne(matching, added(1, 0, 'fc_1', 'call_1', 'lookup'));
    const done = decodeOne(matching, argumentsDone(2, 0, 'fc_1', { name: 'lookup', call_id: 'call_1' }));
    assert.equal(done.type === 'response.function_call_arguments.done' ? done.name : undefined, 'lookup');

    const wrongName = createResponsesStreamDecoder(context());
    decodeOne(wrongName, created());
    decodeOne(wrongName, added(1, 0, 'fc_1', 'call_1', 'lookup'));
    assert.throws(() => wrongName.decode(argumentsDone(2, 0, 'fc_1', { name: 'other' })), /\$\.name/);

    const wrongCall = createResponsesStreamDecoder(context());
    decodeOne(wrongCall, created());
    decodeOne(wrongCall, added(1, 0, 'fc_1', 'call_1', 'lookup'));
    assert.throws(() => wrongCall.decode(argumentsDone(2, 0, 'fc_1', { call_id: 'call_other' })), /\$\.call_id/);
  });

  it('rejects unknown, mismatched, and duplicate-conflicting carriers at stable paths', () => {
    const unknown = createResponsesStreamDecoder(context());
    decodeOne(unknown, created());
    assert.throws(() => unknown.decode(argumentsDone(1, 0, 'fc_unknown')), /\$\.item_id/);

    const wrongIndex = createResponsesStreamDecoder(context());
    decodeOne(wrongIndex, created());
    decodeOne(wrongIndex, added(1, 0, 'fc_1', 'call_1', 'lookup'));
    assert.throws(() => wrongIndex.decode(argumentsDone(2, 1, 'fc_1')), /\$\.output_index/);

    const wrongItem = createResponsesStreamDecoder(context());
    decodeOne(wrongItem, created());
    decodeOne(wrongItem, added(1, 0, 'fc_1', 'call_1', 'lookup'));
    assert.throws(() => wrongItem.decode(argumentsDone(2, 0, 'fc_other')), /\$\.item_id/);

    const duplicate = createResponsesStreamDecoder(context());
    decodeOne(duplicate, created());
    decodeOne(duplicate, added(1, 0, 'fc_1', 'call_1', 'lookup'));
    assert.throws(() => duplicate.decode(added(2, 0, 'fc_1', 'call_1', 'other')), /\$\.item.name/);
  });


  it('keeps function identity isolated across concurrent decoder sessions', async () => {
    const first = createResponsesStreamDecoder(context('resp_first'));
    const second = createResponsesStreamDecoder(context('resp_second'));
    decodeOne(first, created());
    decodeOne(second, created());
    decodeOne(first, added(1, 0, 'fc_shared', 'call_first', 'first_tool'));
    decodeOne(second, added(1, 0, 'fc_shared', 'call_second', 'second_tool'));

    const [firstDone, secondDone] = await Promise.all([
      Promise.resolve().then(() => decodeOne(first, argumentsDone(2, 0, 'fc_shared'))),
      Promise.resolve().then(() => decodeOne(second, argumentsDone(2, 0, 'fc_shared'))),
    ]);
    assert.equal(firstDone.type === 'response.function_call_arguments.done' ? firstDone.name : undefined, 'first_tool');
    assert.equal(secondDone.type === 'response.function_call_arguments.done' ? secondDone.name : undefined, 'second_tool');
  });
});

describe('OpenAI Responses stream terminals', () => {
  it('rejects a text-first stream that ends before its required terminal event', () => {
    const decoder = createResponsesStreamDecoder(context());
    decodeOne(decoder, created());
    decodeOne(decoder, {
      type: 'response.output_item.added',
      sequence_number: 1,
      output_index: 0,
      item: { type: 'message', id: 'msg_text_first', role: 'assistant', status: 'in_progress', content: [] },
    });
    decodeOne(decoder, {
      type: 'response.content_part.added',
      sequence_number: 2,
      output_index: 0,
      item_id: 'msg_text_first',
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
    decodeOne(decoder, {
      type: 'response.output_text.delta',
      sequence_number: 3,
      output_index: 0,
      item_id: 'msg_text_first',
      content_index: 0,
      delta: 'text before a missing terminal',
      logprobs: [],
    });

    assert.throws(() => decoder.finish(), /ended before a terminal event/);
  });
});
