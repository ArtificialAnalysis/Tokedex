import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { continuableTerminalResponse, type ModelStreamEvent, type ProviderIngressContext } from '@tokedex/core/ir';
import { ANTHROPIC_MESSAGES_PROFILE } from './provider/profile.js';
import { createAnthropicStreamDecoder } from './provider/stream-decoder.js';
import { anthropicChunkExtractor } from './chunk-extractor.js';
import { createAnthropicPublicEventProjector } from './public-canonical.js';
import { schemaFailureAsLength } from './schema-failure.js';
import { createGoogleGenerateContentPublicEventProjector, encodeCompiledGoogleGenerateContentResponse } from '../google/compiled-native.js';
import { fromNative } from './translator.js';

const context: ProviderIngressContext = { profile: ANTHROPIC_MESSAGES_PROFILE, publicResponseIdFor: () => 'resp_public' };
type Wire = { readonly type: string } & Record<string, unknown>;

const MESSAGE = { id: 'msg_native', type: 'message', role: 'assistant', model: 'fixture-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0 } };
const COMPLETED = [
  { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_done', name: 'lookup', input: {} } },
  { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"key":"one"}' } },
  { type: 'content_block_stop', index: 0 },
];
const interrupted = (index: number, partial = '{'): Wire[] => [
  { type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'call_cut', name: 'lookup', input: {} } },
  { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: partial } },
];
const turn = (blocks: readonly Wire[], stop: string): Wire[] => [
  { type: 'message_start', message: MESSAGE },
  ...blocks,
  { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null, stop_details: null }, usage: { output_tokens: 2 } },
  { type: 'message_stop' },
];
const decode = (events: readonly Wire[]): ModelStreamEvent[] => {
  const decoder = createAnthropicStreamDecoder(context);
  return [...events.flatMap((event) => [...decoder.decode(event.type, event)]), ...decoder.finish()];
};
const terminalOf = (events: readonly ModelStreamEvent[]) => {
  const event = events.at(-1)!.event;
  assert.ok(event.type === 'response.incomplete');
  return event.response;
};

describe('a call interrupted by the end of an Anthropic turn', () => {
  for (const stop of ['schema_enforcement_failed', 'max_tokens']) {
    it(`is never completed or repaired when the turn ends with ${stop}`, () => {
      const events = decode(turn([...COMPLETED, ...interrupted(1)], stop));
      const done = events.flatMap(({ event }) => event.type === 'response.output_item.done' || event.type === 'response.function_call_arguments.done' ? [event.outputIndex] : []);
      assert.deepEqual(done, [0, 0]);
      const response = terminalOf(events);
      assert.deepEqual(response.output.map((item) => item.type === 'function_call' ? [item.callId, item.arguments] : item.type), [['call_done', '{"key":"one"}']]);
      assert.deepEqual(response.termination, { reason: 'length', nativeReason: stop });
      assert.deepEqual([response.usage?.inputTokens, response.usage?.outputTokens], [3, 2]);
    });

    it(`reaches a Messages caller as Anthropic sent it when the turn ends with ${stop}`, () => {
      const native = turn([...COMPLETED, ...interrupted(1)], stop);
      const projector = createAnthropicPublicEventProjector();
      const frames = decode(native).flatMap((event) => [...projector.project(event)]).flatMap((record) => record.kind === 'event' ? [record.data as unknown as Wire] : []);
      assert.deepEqual(frames.map((frame) => frame.type), native.map((event) => event.type));
      assert.deepEqual(frames.filter((frame) => frame.type === 'content_block_delta'), native.filter((event) => event.type === 'content_block_delta'));
      assert.equal((frames.at(-2)!['delta'] as Record<string, unknown>)['stop_reason'], stop);
    });
  }

  it('stays malformed after any other ending, and for any block that is not a call', () => {
    for (const stop of ['tool_use', 'end_turn', 'refusal', 'pause_turn', 'model_context_window_exceeded']) {
      assert.throws(() => decode(turn(interrupted(0), stop)), /before content blocks stopped/u, stop);
    }
    const text = [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }];
    assert.throws(() => decode(turn(text, 'schema_enforcement_failed')), /before content blocks stopped/u);
  });

  it('is accepted by the Chat-shaped extractor after the same endings only', () => {
    const extract = (stop: string) => {
      const state = anthropicChunkExtractor.newState();
      return turn(interrupted(0), stop).flatMap((event) => [...anthropicChunkExtractor.extract({ event: event.type, data: event }, state)]);
    };
    for (const stop of ['schema_enforcement_failed', 'max_tokens']) assert.ok(extract(stop).some((delta) => delta.finishReason === 'length'), stop);
    assert.throws(() => extract('end_turn'), /before content blocks stopped/u);
  });
});

it('a turn that failed its schema is not continued, and a cut-short one still is', () => {
  assert.equal(continuableTerminalResponse(terminalOf(decode(turn(COMPLETED, 'schema_enforcement_failed')))), false);
  assert.equal(continuableTerminalResponse(terminalOf(decode(turn(COMPLETED, 'max_tokens')))), true);
});

it('an empty buffered schema failure is a reply, not a malformed one', () => {
  const reply = (stop_reason: string) => fromNative({ id: 'msg_native', model: 'fixture-model', role: 'assistant', content: [], stop_reason, usage: { input_tokens: 3, output_tokens: 2 } }, 'anthropic', false);
  assert.equal(reply('schema_enforcement_failed').finishReason, 'length');
  assert.throws(() => reply('end_turn'), /no content blocks/u);
});

for (const policy of ['strict', 'best_effort'] as const) {
  it(`Gemini explains a failed schema on the buffered and streamed final candidate under ${policy}`, () => {
    const fidelity = { policy, providerProfileId: 'fixture', fidelity: 'lossy_transform', degradations: [schemaFailureAsLength] } as const;
    const response = { ...terminalOf(decode(turn([], 'schema_enforcement_failed'))), termination: { reason: 'length' } } as const;
    const coordinate = { responseIndex: 0, inputIndex: 0, candidateIndex: 0 };
    const buffered = encodeCompiledGoogleGenerateContentResponse({ responses: [response], coordinates: [coordinate], fidelity });
    const projector = createGoogleGenerateContentPublicEventProjector();
    projector.project({ ...coordinate, event: { type: 'response.created', sequenceNumber: 0, responseId: response.id, response: { ...response, status: 'in_progress' } } });
    const [last] = projector.project({ ...coordinate, fidelity, event: { type: 'response.incomplete', sequenceNumber: 1, responseId: response.id, response } });
    assert.ok(last?.kind === 'event');
    for (const reply of [buffered, last.data]) {
      const [candidate] = (reply as { candidates: { finishReason: string; finishMessage: string }[] }).candidates;
      assert.equal(candidate!.finishReason, 'MAX_TOKENS');
      assert.match(candidate!.finishMessage, /^schema_enforcement_failed: .*Discard this reply/u);
    }
  });
}
