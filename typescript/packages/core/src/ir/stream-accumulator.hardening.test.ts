import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { CanonicalValidationError } from './errors.js';
import { accumulateCanonicalStream, accumulateModelInvocationStream, CanonicalStreamAccumulator } from './stream-accumulator.js';
import type { CanonicalResponse } from './response.js';
import type { CanonicalStreamEvent, ModelStreamEvent } from './stream-events.js';
import type { OutputContentPart } from './content.js';
import type { OutputItem } from './items.js';

const response: CanonicalResponse = {
  id: 'resp_test',
  object: 'response',
  provider: 'test',
  model: 'test-model',
  createdAt: 1,
  status: 'in_progress',
  output: [],
};

function created(sequenceNumber = 0): CanonicalStreamEvent {
  return { type: 'response.created', sequenceNumber, responseId: response.id, response };
}

function messageAdded(sequenceNumber = 1): CanonicalStreamEvent {
  return {
    type: 'response.output_item.added',
    sequenceNumber,
    responseId: response.id,
    outputIndex: 0,
    item: {
      type: 'message',
      id: 'msg_test',
      assistantMessageId: 'am_1',
      status: 'in_progress',
      role: 'assistant',
      content: [],
    },
  };
}

function reasoningAdded(sequenceNumber = 1): CanonicalStreamEvent {
  return {
    type: 'response.output_item.added',
    sequenceNumber,
    responseId: response.id,
    outputIndex: 0,
    item: {
      type: 'reasoning',
      id: 'rs_test',
      assistantMessageId: 'am_1',
      status: 'in_progress',
      content: [{ type: 'reasoning_text', text: '' }],
      summary: [],
    },
  };
}

const position = { sequenceNumber: 1, responseId: response.id, itemId: 'item_test', outputIndex: 0 };
const contentPosition = { ...position, contentIndex: 0 };
const textCarriers: readonly {
  part: OutputContentPart;
  delta: CanonicalStreamEvent;
  done: CanonicalStreamEvent;
  final: OutputContentPart;
}[] = [
  {
    part: { type: 'output_text', text: 'start', annotations: [] },
    delta: { ...contentPosition, type: 'response.output_text.delta', delta: ' appended' },
    done: { ...contentPosition, type: 'response.output_text.done', text: 'final' },
    final: { type: 'output_text', text: 'final', annotations: [] },
  },
  {
    part: { type: 'refusal', refusal: 'start' },
    delta: { ...contentPosition, type: 'response.refusal.delta', delta: ' appended' },
    done: { ...contentPosition, type: 'response.refusal.done', refusal: 'final' },
    final: { type: 'refusal', refusal: 'final' },
  },
  {
    part: { type: 'reasoning_text', text: 'start' },
    delta: { ...contentPosition, type: 'response.reasoning_text.delta', delta: ' appended' },
    done: { ...contentPosition, type: 'response.reasoning_text.done', text: 'final' },
    final: { type: 'reasoning_text', text: 'final' },
  },
  {
    part: { type: 'output_audio', transcript: 'start' },
    delta: { ...contentPosition, type: 'response.audio.transcript.delta', delta: ' appended' },
    done: { ...contentPosition, type: 'response.audio.transcript.done', transcript: 'final' },
    final: { type: 'output_audio', transcript: 'final' },
  },
];

function withContent(part: OutputContentPart): CanonicalStreamAccumulator {
  const item: OutputItem = part.type === 'reasoning_text'
    ? { type: 'reasoning', id: 'item_test', assistantMessageId: 'am_1', status: 'in_progress', content: [part], summary: [] }
    : { type: 'message', id: 'item_test', assistantMessageId: 'am_1', status: 'in_progress', role: 'assistant', content: [part] };
  return withItem(item);
}

function withItem(item: OutputItem): CanonicalStreamAccumulator {
  const accumulator = new CanonicalStreamAccumulator();
  accumulator.apply({ type: 'response.created', sequenceNumber: 0, responseId: response.id, response: { ...response, output: [item] } });
  return accumulator;
}

const toolBase = { id: 'item_test', assistantMessageId: 'am_1', status: 'in_progress' } as const;
const toolCarriers: readonly {
  item: OutputItem;
  delta: CanonicalStreamEvent;
  done: CanonicalStreamEvent;
  final: OutputItem;
}[] = [
  {
    item: { ...toolBase, type: 'function_call', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: 'start' },
    delta: { ...position, type: 'response.function_call_arguments.delta', delta: ' appended' },
    done: { ...position, type: 'response.function_call_arguments.done', name: 'lookup', value: 'final' },
    final: { ...toolBase, type: 'function_call', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: 'final' },
  },
  {
    item: { ...toolBase, type: 'custom_tool_call', callId: 'call_1', callIdSource: 'provider', name: 'lookup', input: 'start' },
    delta: { ...position, type: 'response.custom_tool_call_input.delta', delta: ' appended' },
    done: { ...position, type: 'response.custom_tool_call_input.done', value: 'final' },
    final: { ...toolBase, type: 'custom_tool_call', callId: 'call_1', callIdSource: 'provider', name: 'lookup', input: 'final' },
  },
  {
    item: { ...toolBase, type: 'mcp_call', serverLabel: 'fixture', name: 'lookup', arguments: 'start' },
    delta: { ...position, type: 'response.mcp_call_arguments.delta', delta: ' appended' },
    done: { ...position, type: 'response.mcp_call_arguments.done', value: 'final' },
    final: { ...toolBase, type: 'mcp_call', serverLabel: 'fixture', name: 'lookup', arguments: 'final' },
  },
  {
    item: { ...toolBase, type: 'code_interpreter_call', containerId: 'container_1', code: 'start' },
    delta: { ...position, type: 'response.code_interpreter_call_code.delta', delta: ' appended' },
    done: { ...position, type: 'response.code_interpreter_call_code.done', value: 'final' },
    final: { ...toolBase, type: 'code_interpreter_call', containerId: 'container_1', code: 'final' },
  },
];

describe('CanonicalStreamAccumulator lifecycle hardening', () => {
  for (const mode of ['delta', 'done'] as const) {
    it(`rejects ${mode} text events for another content carrier without changing that content`, () => {
      for (const [index, fixture] of textCarriers.entries()) {
        const wrongPart = textCarriers[(index + 1) % textCarriers.length]!.part;
        const mismatched = withContent(wrongPart);
        const before = mismatched.current();
        assert.throws(() => mismatched.apply(fixture[mode]), CanonicalValidationError, fixture[mode].type);
        assert.deepEqual(mismatched.current(), before);
        const matching = withContent(fixture.part);
        matching.apply(fixture.delta);
        matching.apply({ ...fixture.done, sequenceNumber: 2 });
        const expected = withContent(fixture.final).current();
        assert.deepEqual(matching.current(), expected);
      }
    });

    it(`rejects ${mode} tool events for another payload carrier without changing that payload`, () => {
      for (const [index, fixture] of toolCarriers.entries()) {
        const wrongItem = toolCarriers[(index + 1) % toolCarriers.length]!.item;
        const mismatched = withItem(wrongItem);
        const before = mismatched.current();
        assert.throws(() => mismatched.apply(fixture[mode]), CanonicalValidationError, fixture[mode].type);
        assert.deepEqual(mismatched.current(), before);
        const matching = withItem(fixture.item);
        matching.apply(fixture.delta);
        matching.apply({ ...fixture.done, sequenceNumber: 2 });
        assert.deepEqual(matching.current()?.output, [fixture.final]);
      }
    });
  }

  it('rejects mixed response IDs and duplicate or out-of-order sequence numbers', () => {
    const mixed = new CanonicalStreamAccumulator();
    mixed.apply(created());
    assert.throws(() => mixed.apply({ ...messageAdded(), responseId: 'resp_other' }), /responseId/);

    const duplicate = new CanonicalStreamAccumulator();
    duplicate.apply(created());
    assert.throws(() => duplicate.apply(messageAdded(0)), /sequenceNumber/);

    const outOfOrder = new CanonicalStreamAccumulator();
    outOfOrder.apply(created(2));
    assert.throws(() => outOfOrder.apply(messageAdded(1)), /sequenceNumber/);
  });

  it('rejects sparse output, content, summary, and annotation writes', () => {
    const output = new CanonicalStreamAccumulator();
    output.apply(created());
    const sparseItem = messageAdded();
    if (sparseItem.type !== 'response.output_item.added') throw new Error('fixture type changed');
    assert.throws(() => output.apply({ ...sparseItem, outputIndex: 2 }), /sparse output/);

    const content = new CanonicalStreamAccumulator();
    content.apply(created());
    content.apply(messageAdded());
    assert.throws(() => content.apply({
      type: 'response.content_part.added', sequenceNumber: 2, responseId: response.id,
      itemId: 'msg_test', outputIndex: 0, contentIndex: 2,
      part: { type: 'output_text', text: '', annotations: [] },
    }), /sparse content/);

    const summary = new CanonicalStreamAccumulator();
    summary.apply(created());
    summary.apply(reasoningAdded());
    assert.throws(() => summary.apply({
      type: 'response.reasoning_summary_part.added', sequenceNumber: 2, responseId: response.id,
      itemId: 'rs_test', outputIndex: 0, summaryIndex: 2,
      part: { type: 'summary_text', text: 'late' },
    }), /sparse summary/);

    const annotation = new CanonicalStreamAccumulator();
    annotation.apply(created());
    annotation.apply(messageAdded());
    annotation.apply({
      type: 'response.content_part.added', sequenceNumber: 2, responseId: response.id,
      itemId: 'msg_test', outputIndex: 0, contentIndex: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
    assert.throws(() => annotation.apply({
      type: 'response.output_text.annotation.added', sequenceNumber: 3, responseId: response.id,
      itemId: 'msg_test', outputIndex: 0, contentIndex: 0, annotationIndex: 2,
      annotation: { type: 'url_citation', url: 'https://example.test', title: 'example', startIndex: 0, endIndex: 1 },
    }), /sparse annotation/);
  });

  it('rejects incompatible reasoning parts and misaddressed done text', () => {
    const reasoning = new CanonicalStreamAccumulator();
    reasoning.apply(created());
    reasoning.apply(reasoningAdded());
    assert.throws(() => reasoning.apply({
      type: 'response.content_part.added', sequenceNumber: 2, responseId: response.id,
      itemId: 'rs_test', outputIndex: 0, contentIndex: 1,
      part: { type: 'output_text', text: 'wrong', annotations: [] },
    }), /reasoning content only accepts reasoning_text/);

    const media = new CanonicalStreamAccumulator();
    media.apply(created());
    media.apply(messageAdded());
    media.apply({
      type: 'response.content_part.added', sequenceNumber: 2, responseId: response.id,
      itemId: 'msg_test', outputIndex: 0, contentIndex: 0,
      part: { type: 'output_media', modality: 'image', source: { type: 'base64', data: 'AA==', mediaType: 'image/png' } },
    });
    assert.throws(() => media.apply({
      type: 'response.output_text.done', sequenceNumber: 3, responseId: response.id,
      itemId: 'msg_test', outputIndex: 0, contentIndex: 0, text: 'wrong',
    }), /does not accept text values/);
  });


  it('rejects an event whose itemId does not identify the addressed output item', () => {
    const accumulator = new CanonicalStreamAccumulator();
    accumulator.apply(created());
    accumulator.apply(messageAdded());

    assert.throws(
      () => accumulator.apply({
        type: 'response.content_part.added',
        sequenceNumber: 2,
        responseId: response.id,
        itemId: 'msg_other',
        outputIndex: 0,
        contentIndex: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      }),
      CanonicalValidationError,
    );
  });

  it('rejects output_item.done when no matching output_item.added was observed', () => {
    const accumulator = new CanonicalStreamAccumulator();
    accumulator.apply(created());

    assert.throws(
      () => accumulator.apply({
        type: 'response.output_item.done',
        sequenceNumber: 1,
        responseId: response.id,
        outputIndex: 0,
        item: {
          type: 'message',
          id: 'msg_test',
          assistantMessageId: 'am_1',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'unannounced', annotations: [] }],
        },
      }),
      CanonicalValidationError,
    );
  });

  it('does not expose a stale in-progress response as the value of an errored stream', () => {
    const accumulator = new CanonicalStreamAccumulator();
    accumulator.apply(created());
    accumulator.apply({
      type: 'error',
      sequenceNumber: 1,
      responseId: response.id,
      error: { code: 'upstream_error', message: 'stream failed' },
    });

    assert.throws(() => accumulator.value(), CanonicalValidationError);
  });

  it('rejects replay state events whose target is not a permitted carrier', () => {
    const itemTarget = new CanonicalStreamAccumulator();
    itemTarget.apply(created());
    itemTarget.apply(messageAdded());
    assert.throws(() => itemTarget.apply({
      type: 'response.provider_replay_state.added',
      sequenceNumber: 2,
      responseId: response.id,
      itemId: 'msg_test',
      outputIndex: 0,
      state: { type: 'anthropic.thinking', signature: 'sig' },
    }), /anthropic\.thinking cannot target message/);

    const contentTarget = new CanonicalStreamAccumulator();
    contentTarget.apply(created());
    contentTarget.apply(messageAdded());
    contentTarget.apply({
      type: 'response.content_part.added',
      sequenceNumber: 2,
      responseId: response.id,
      itemId: 'msg_test',
      outputIndex: 0,
      contentIndex: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
    assert.throws(() => contentTarget.apply({
      type: 'response.provider_replay_state.added',
      sequenceNumber: 3,
      responseId: response.id,
      itemId: 'msg_test',
      outputIndex: 0,
      contentIndex: 0,
      state: { type: 'openai.audio', audioId: 'audio_1' },
    }), /openai\.audio cannot target output_text/);
  });

  it('attaches xAI encrypted reasoning to its reasoning item', () => {
    const accumulator = new CanonicalStreamAccumulator();
    accumulator.apply(created());
    accumulator.apply(reasoningAdded());
    accumulator.apply({
      type: 'response.provider_replay_state.added',
      sequenceNumber: 2,
      responseId: response.id,
      itemId: 'rs_test',
      outputIndex: 0,
      state: { type: 'xai.reasoning', encryptedContent: 'xai-blob' },
    });
    const item = accumulator.current()?.output[0];
    assert.equal(item?.type, 'reasoning');
    assert.deepEqual(item?.type === 'reasoning' ? item.providerState : undefined, [{ type: 'xai.reasoning', encryptedContent: 'xai-blob' }]);
  });

  it('rejects a second replay-state event for the same carrier', () => {
    const accumulator = new CanonicalStreamAccumulator();
    accumulator.apply(created());
    accumulator.apply(reasoningAdded());
    accumulator.apply({
      type: 'response.provider_replay_state.added',
      sequenceNumber: 2,
      responseId: response.id,
      itemId: 'rs_test',
      outputIndex: 0,
      state: { type: 'anthropic.thinking', signature: 'sig-a' },
    });

    assert.throws(() => accumulator.apply({
      type: 'response.provider_replay_state.added',
      sequenceNumber: 3,
      responseId: response.id,
      itemId: 'rs_test',
      outputIndex: 0,
      state: { type: 'anthropic.thinking', signature: 'sig-b' },
    }), /carrier already owns provider replay state/);
  });

  it('rejects every event after a terminal response lifecycle event', () => {
    const accumulator = new CanonicalStreamAccumulator();
    accumulator.apply(created());
    accumulator.apply({
      type: 'response.completed',
      sequenceNumber: 1,
      responseId: response.id,
      response: {
        ...response,
        completedAt: 2,
        status: 'completed',
        termination: { reason: 'stop' },
      },
    });

    assert.throws(() => accumulator.apply(messageAdded(2)), CanonicalValidationError);
  });

  it('rejects function argument completion whose name does not match its target', () => {
    const accumulator = new CanonicalStreamAccumulator();
    accumulator.apply(created());
    accumulator.apply({
      type: 'response.output_item.added',
      sequenceNumber: 1,
      responseId: response.id,
      outputIndex: 0,
      item: {
        type: 'function_call',
        id: 'fc_1',
        assistantMessageId: 'am_1',
        status: 'in_progress',
        callId: 'call_1',
        callIdSource: 'provider',
        name: 'lookup',
        arguments: '',
      },
    });
    assert.throws(() => accumulator.apply({
      type: 'response.function_call_arguments.done',
      sequenceNumber: 2,
      responseId: response.id,
      itemId: 'fc_1',
      outputIndex: 0,
      name: 'other',
      value: '{}',
    }), /must match the target function name/);
  });


  it('rejects changing invocation identity across stream events', () => {
    assert.throws(() => accumulateModelInvocationStream([
      { responseIndex: 0, inputIndex: 0, candidateIndex: 0, invocation: { id: 'one' }, event: created() },
      { responseIndex: 0, inputIndex: 0, candidateIndex: 0, invocation: { id: 'two' }, event: messageAdded() },
    ]), CanonicalValidationError);
  });

  it('accepts exactly one candidate-less invocation terminal and rejects every mixed lifecycle', () => {
    const terminal: ModelStreamEvent = {
      event: {
        type: 'invocation.completed', sequenceNumber: 0,
        result: {
          invocation: { id: 'invoke_blocked', providerInvocationId: 'native_blocked' },
          responses: [], coordinates: [], extensions: { 'google.gemini': { promptFeedback: { blockReason: 'SAFETY' } } },
        },
      },
    };
    assert.deepEqual(accumulateModelInvocationStream([terminal]), terminal.event.result);
    assert.throws(() => accumulateModelInvocationStream([{
      ...terminal,
      event: { ...terminal.event, result: { ...terminal.event.result, extensions: {} } },
    }]), CanonicalValidationError);
    assert.throws(() => accumulateCanonicalStream([terminal]), /does not accept an invocation terminal/);
    const candidate: ModelStreamEvent = { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: created() };
    assert.throws(() => accumulateModelInvocationStream([terminal, terminal]), /after an invocation terminal/);
    assert.throws(() => accumulateModelInvocationStream([terminal, candidate]), /after an invocation terminal/);
    assert.throws(() => accumulateModelInvocationStream([candidate, terminal]), /cannot mix invocation and candidate events/);
  });
});
