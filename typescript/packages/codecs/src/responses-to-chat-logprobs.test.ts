import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { FidelityError, type ModelInvocationResult, type ModelStreamEvent, type ProviderIngressContext } from '@tokedex/core/ir';
import { createOpenAiChatPublicEventProjector, encodeOpenAiChatPublicResponse } from './openai-chat/public-canonical.js';
import { createResponsesStreamDecoder } from './responses/provider/stream-decoder.js';
import { decodeResponsesResponse } from './responses/provider/decode-response.js';
import { OPENAI_RESPONSES_PROFILE } from './responses/provider/profile.js';

const META = { id: 'chatcmpl_public', model: 'fixture-public-model', created: 1 };

function ingress(): ProviderIngressContext {
  return { profile: OPENAI_RESPONSES_PROFILE, publicResponseIdFor: () => 'resp_public' };
}

interface WireToken { readonly token: string; readonly logprob: number; readonly bytes: readonly number[] | null; readonly top_logprobs: readonly unknown[] }

const HEL: WireToken = { token: 'Hel', logprob: -0.25, bytes: [72, 101, 108], top_logprobs: [
  { token: 'Hel', logprob: -0.25, bytes: [72, 101, 108] }, { token: 'Hi', logprob: -1.5, bytes: [72, 105] },
] };
const LO: WireToken = { token: 'lo', logprob: -0.5, bytes: [108, 111], top_logprobs: [{ token: 'lo', logprob: -0.5, bytes: [108, 111] }] };
const BANG: WireToken = { token: '!', logprob: -0.75, bytes: null, top_logprobs: [] };

const responseBody = (content: readonly unknown[]) => ({
  id: 'resp_native', object: 'response', model: 'provider-private-model', created_at: 1, status: 'completed',
  output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content }],
  usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
});

const chatLogprobs = (entries: readonly WireToken[]) => ({ content: entries, refusal: null });

describe('Responses output_text logprobs answered to a Chat client', () => {
  it('buffered: every text part\'s tokens become the choice\'s logprobs.content, in order', () => {
    const result = decodeResponsesResponse(responseBody([
      { type: 'output_text', text: 'Hello', annotations: [], logprobs: [HEL, LO] },
      { type: 'output_text', text: '!', annotations: [], logprobs: [BANG] },
    ]), ingress());
    const wire = encodeOpenAiChatPublicResponse(result, META);
    assert.equal(wire.choices[0]!.message.content, 'Hello!');
    assert.deepEqual(wire.choices[0]!.logprobs, chatLogprobs([HEL, LO, BANG]));
  });

  it('buffered: the empty list OpenAI sends when none were asked for stays null', () => {
    const wire = encodeOpenAiChatPublicResponse(decodeResponsesResponse(responseBody([
      { type: 'output_text', text: 'Hello', annotations: [], logprobs: [] },
    ]), ingress()), META);
    assert.equal(wire.choices[0]!.logprobs, null);
  });

  it('buffered: a token whose alternatives have alternatives has no Chat carrier', () => {
    const result: ModelInvocationResult = {
      responses: [{
        id: 'resp_public', object: 'response', provider: 'openai', model: 'provider-private-model', createdAt: 1, status: 'completed',
        output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', assistantMessageId: 'assistant', content: [{
          type: 'output_text', text: 'Hel', annotations: [],
          logprobs: [{ token: 'Hel', logprob: -0.25, topLogprobs: [{ token: 'Hel', logprob: -0.25, topLogprobs: [{ token: 'H', logprob: -3 }] }] }],
        }] }],
        termination: { reason: 'stop' },
      }],
      coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    };
    assert.throws(() => encodeOpenAiChatPublicResponse(result, META), (error: unknown) => error instanceof FidelityError
      && error.issues.some((issue) => issue.path.endsWith('.logprobs')));
  });

  const streamEvents = (deltas: readonly (readonly [string, readonly unknown[]])[], doneLogprobs: readonly unknown[]): readonly unknown[] => {
    const common = { output_index: 0, item_id: 'msg_1', content_index: 0 };
    const text = deltas.map(([delta]) => delta).join('');
    const part = { type: 'output_text', text, annotations: [], logprobs: doneLogprobs };
    const item = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [part] };
    return [
      { type: 'response.created', sequence_number: 0, response: { id: 'resp_native', object: 'response', model: 'provider-private-model', created_at: 1, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', sequence_number: 2, ...common, part: { type: 'output_text', text: '', annotations: [] } },
      ...deltas.map(([delta, logprobs], index) => ({ type: 'response.output_text.delta', sequence_number: 3 + index, ...common, delta, logprobs })),
      { type: 'response.output_text.done', sequence_number: 3 + deltas.length, ...common, text, logprobs: doneLogprobs },
      { type: 'response.content_part.done', sequence_number: 4 + deltas.length, ...common, part },
      { type: 'response.output_item.done', sequence_number: 5 + deltas.length, output_index: 0, item },
      { type: 'response.completed', sequence_number: 6 + deltas.length, response: responseBody([part]) },
    ];
  };

  const project = (events: readonly unknown[]) => {
    const decoder = createResponsesStreamDecoder(ingress());
    const projector = createOpenAiChatPublicEventProjector(META);
    return events.flatMap((raw) => decoder.decode(raw)).flatMap((event: ModelStreamEvent) => projector.project(event))
      .flatMap((record) => record.kind === 'event' ? [record.data as { choices: { delta: { content?: string }; logprobs?: unknown }[] }] : []);
  };

  it('streamed: each delta\'s tokens ride its chunk, and the finished text does not repeat them', () => {
    const chunks = project(streamEvents([['Hel', [HEL]], ['lo!', [LO, BANG]]], [HEL, LO, BANG]));
    assert.equal(chunks.map((chunk) => chunk.choices[0]?.delta.content ?? '').join(''), 'Hello!');
    assert.deepEqual(chunks.flatMap((chunk) => chunk.choices[0]?.logprobs === undefined ? [] : [chunk.choices[0].logprobs]),
      [chatLogprobs([HEL]), chatLogprobs([LO, BANG])]);
  });

  it('streamed: no chunk carries logprobs when none were asked for', () => {
    const chunks = project(streamEvents([['Hello', []]], []));
    assert.ok(chunks.every((chunk) => chunk.choices[0]?.logprobs === undefined));
  });

  it('streamed: a token whose alternatives have alternatives has no Chat carrier', () => {
    const nested = { ...HEL, top_logprobs: [{ token: 'Hel', logprob: -0.25, bytes: [72, 101, 108], top_logprobs: [{ token: 'H', logprob: -3 }] }] };
    assert.throws(() => project(streamEvents([['Hel', [nested]]], [nested])), FidelityError);
  });
});
